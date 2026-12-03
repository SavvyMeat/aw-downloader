import { axios } from '#services/http_clients'
import Config from '#models/config'
import { logger } from '#services/logger_service'
import { DateTime } from 'luxon'
import cache from '@adonisjs/cache/services/main'
import { waitForCommand, type WaitForCommandOptions } from '../helpers/arr_command.js'

export interface SonarrStatistics {
  episodeCount: number
  episodeFileCount: number
  totalEpisodeCount: number
  percentOfEpisodes?: number
  previousAiring?: string
  sizeOnDisk?: number
}
export interface SonarrSeries {
  id: number
  title: string
  path: string
  alternateTitles: Array<{ title: string; sceneSeasonNumber: number }>
  overview: string
  status: string
  seriesType: string
  monitored: boolean
  seasons: Array<{
    seasonNumber: number
    monitored: boolean
    statistics: SonarrStatistics
  }>
  year: number
  network: string
  genres: string[]
  tags: number[]
  images: Array<{ coverType: string; url: string; remoteUrl: string }>
  statistics: SonarrStatistics
}

export interface SonarrEpisode {
  id: number
  seriesId: number
  seasonNumber: number
  episodeNumber: number
  title: string
  overview?: string
  airDateUtc: string | null
  monitored: boolean
  hasFile: boolean
  episodeFileId?: number
}

export interface SonarrEpisodeFile {
  id: number
  seriesId: number
  seasonNumber: number
  relativePath: string
  path: string
  size: number
  releaseGroup?: string
}

export interface SonarrLanguage {
  id: number
  name?: string
}

export interface SonarrQualityModel {
  quality: {
    id: number
    name?: string
    source?: string
    resolution?: number
  }
  revision: {
    version: number
    real: number
    isRepack: boolean
  }
}

export type SonarrReleaseType = 'unknown' | 'singleEpisode' | 'multiEpisode' | 'seasonPack'

/**
 * Episode file fields that Sonarr allows to change (PUT /api/v3/episodefile/bulk).
 * Every field is optional: only the ones that are set are changed.
 */
export interface SonarrEpisodeFileChanges {
  releaseGroup?: string
  languages?: SonarrLanguage[]
  quality?: SonarrQualityModel
  /** Applied by Sonarr only if it looks like a scene release title */
  sceneName?: string
  indexerFlags?: number
  releaseType?: SonarrReleaseType
}

export interface SonarrWantedRecord {
  id: number
  seriesId: number
  seasonNumber: number
  episodeNumber: number
  title: string
  airDateUtc: string
  monitored: boolean
  series: SonarrSeries
  absoluteEpisodeNumber?: number
}

export interface SonarrWantedResponse {
  records: SonarrWantedRecord[]
  totalRecords: number
}

export interface SonarrRootFolder {
  id: number
  path: string
  accessible: boolean
  freeSpace: number
  totalSpace: number
  unmappedFolders?: Array<{ name: string; path: string }>
}

export interface SonarrTag {
  id: number
  label: string
}

export interface SonarrAirDateInfo {
  hasValidAirDate: boolean
  startDate: string | null
  endDate: string | null
}

interface SeriesCache {
  series: SonarrSeries
  timestamp: number
}

export class SonarrService {
  private sonarrUrl: string | null = null
  private sonarrToken: string | null = null
  private static healthy: boolean = false
  private static lastCheck: Date | null = null
  private static seriesCache: Map<number, SeriesCache> = new Map()

  /**
   * Initialize the service with Sonarr configuration
   * This should be called before making any API requests
   */
  async initialize(): Promise<void> {
    this.sonarrUrl = await Config.get('sonarr_url')
    this.sonarrToken = await Config.get('sonarr_token')

    if (!this.sonarrUrl || !this.sonarrToken) {
      throw new Error('Sonarr URL or API token not configured')
    }
    this.sonarrUrl = this.sonarrUrl.replace(/\/+$/, '')
  }

  /**
   * Check if the service is initialized
   */
  private ensureInitialized(): void {
    if (!this.sonarrUrl || !this.sonarrToken) {
      throw new Error('SonarrService not initialized. Call initialize() first.')
    }
  }

  /**
   * Check if Sonarr is healthy before making requests
   */
  private ensureHealthy(): void {
    if (!SonarrService.healthy) {
      throw new Error('Sonarr is currently unavailable. Please check your configuration.')
    }
  }

  /**
   * Fetch all series from Sonarr
   */
  async getAllSeries(): Promise<SonarrSeries[]> {
    this.ensureInitialized()
    this.ensureHealthy()

    try {
      const response = await axios.get<SonarrSeries[]>(`${this.sonarrUrl}/api/v3/series`, {
        headers: {
          'X-Api-Key': this.sonarrToken,
        },
      })

      return response.data
    } catch (error) {
      logger.error('SonarrService', 'Errore durante il recupero delle serie da Sonarr', error)
      throw error
    }
  }

  /**
   * Get episodes for a specific series
   */
  async getSeriesEpisodes(seriesId: number): Promise<SonarrEpisode[]> {
    const cacheKey = `series_episodes:${seriesId}`

    try {
      // Try to get from cache first
      const cached = await cache.get({ key: cacheKey })
      if (cached !== null && cached !== undefined) {
        return cached as SonarrEpisode[]
      }

      this.ensureInitialized()
      this.ensureHealthy()

      const response = await axios.get<SonarrEpisode[]>(
        `${this.sonarrUrl}/api/v3/episode?seriesId=${seriesId}`,
        {
          headers: {
            'X-Api-Key': this.sonarrToken,
          },
        }
      )

      // Cache the result for 5 minutes
      await cache.set({ key: cacheKey, value: response.data, ttl: '5m' })

      return response.data
    } catch (error) {
      logger.error('SonarrService', `Errore durante il recupero degli episodi`, error)
      throw error
    }
  }

  /**
   * Get a single series by ID with caching (5 minutes TTL)
   * @param seriesId - The Sonarr series ID
   * @returns The series data
   */
  async getSeriesById(seriesId: number): Promise<SonarrSeries> {
    this.ensureInitialized()
    this.ensureHealthy()

    try {
      const response = await axios.get<SonarrSeries>(
        `${this.sonarrUrl}/api/v3/series/${seriesId}`,
        {
          headers: {
            'X-Api-Key': this.sonarrToken,
          },
        }
      )

      return response.data
    } catch (error) {
      logger.error('SonarrService', `Errore durante il recupero della serie`, error)
      throw error
    }
  }

  /**
   * Get a specific episode by series ID, season number, and episode number
   * This does NOT use cache to ensure we get the latest file ID after rescan
   * @param seriesId - The Sonarr series ID
   * @param seasonNumber - The season number
   * @param episodeNumber - The episode number
   * @returns The episode data or null if not found
   */
  async getEpisode(episodeId: number): Promise<SonarrEpisode> {
    this.ensureInitialized()
    this.ensureHealthy()

    try {
      const response = await axios.get<SonarrEpisode>(
        `${this.sonarrUrl}/api/v3/episode/${episodeId}`,
        {
          headers: {
            'X-Api-Key': this.sonarrToken,
          },
        }
      )
      return response.data
    } catch (error) {
      logger.error('SonarrService', `Errore durante il recupero dell'episodio`, error)
      throw error
    }
  }

  /**
   * Get an episode file by ID
   */
  async getEpisodeFile(episodeFileId: number): Promise<SonarrEpisodeFile> {
    this.ensureInitialized()
    this.ensureHealthy()

    try {
      const response = await axios.get<SonarrEpisodeFile>(
        `${this.sonarrUrl}/api/v3/episodefile/${episodeFileId}`,
        {
          headers: {
            'X-Api-Key': this.sonarrToken,
          },
        }
      )
      return response.data
    } catch (error) {
      logger.error('SonarrService', `Errore durante il recupero del file dell'episodio`, error)
      throw error
    }
  }

  /**
   * Clear cache for a specific series or all series
   * @param seriesId - Optional series ID to clear. If not provided, clears all cache
   */
  static clearSeriesCache(seriesId?: number): void {
    if (seriesId !== undefined) {
      SonarrService.seriesCache.delete(seriesId)
    } else {
      SonarrService.seriesCache.clear()
    }
  }

  /**
   * Fetch wanted/missing episodes from Sonarr
   */
  async getWantedMissingEpisodes(
    pageSize: number = 100,
    sortKey: string = 'airDateUtc',
    sortDirection: 'ascending' | 'descending' = 'descending',
    page: number = 1
  ): Promise<SonarrWantedResponse> {
    this.ensureInitialized()

    try {
      const response = await axios.get<SonarrWantedResponse>(
        `${this.sonarrUrl}/api/v3/wanted/missing`,
        {
          headers: {
            'X-Api-Key': this.sonarrToken,
          },
          params: {
            page,
            pageSize,
            sortKey,
            sortDirection,
            includeSeries: true,
            monitored: true,
          },
        }
      )

      return response.data
    } catch (error) {
      logger.error('SonarrService', 'Errore durante il recupero degli episodi mancanti', error)
      throw error
    }
  }

  /**
   * Check if a season has episodes with valid air dates
   * Results are cached for 5 minutes
   */
  async getSeasonAirDateInfo(seriesId: number, seasonNumber: number): Promise<SonarrAirDateInfo> {
    this.ensureInitialized()

    const cacheKey = `season_valid_episodes:${seriesId}:${seasonNumber}`

    try {
      // Try to get from cache first
      const cached = await cache.get({ key: cacheKey })
      if (cached !== null && cached !== undefined) {
        return cached as {
          hasValidAirDate: boolean
          startDate: string | null
          endDate: string | null
        }
      }

      // Not in cache, fetch from API
      const episodes = await this.getSeriesEpisodes(seriesId)
      const seasonEpisodes = episodes.filter((ep) => ep.seasonNumber === seasonNumber)

      // Get first and last air dates
      const [startDate, endDate] = seasonEpisodes
        .filter((ep) => ep.airDateUtc)
        .reduce<[string | null, string | null]>(
          ([startDate, endDate], currentEpisode) => {
            const date = DateTime.fromISO(currentEpisode.airDateUtc!)
            if (startDate === null || date < DateTime.fromISO(startDate)) {
              startDate = currentEpisode.airDateUtc!
            }
            if (endDate === null || date > DateTime.fromISO(endDate)) {
              endDate = currentEpisode.airDateUtc!
            }
            return [startDate, endDate]
          },
          [null, null]
        )

      let firstAirDate: DateTime | null = null
      let hasValidAirDate = false
      if (startDate) {
        // Check if at least one episode has a valid air date (past or up to 2 weeks in the future)
        const now = DateTime.now()
        const twoWeeksFromNow = now.plus({ weeks: 2 })

        firstAirDate = DateTime.fromISO(startDate)
        hasValidAirDate = firstAirDate.isValid && firstAirDate <= twoWeeksFromNow
      }

      const response = { hasValidAirDate, startDate, endDate }

      // Cache the result for 5 minutes
      await cache.set({ key: cacheKey, value: response, ttl: '5m' })

      return response
    } catch (error) {
      logger.error(
        'SonarrService',
        `Errore durante il controllo degli episodi`,
        error
      )
      return { hasValidAirDate: false, startDate: null, endDate: null }
    }
  }

  /**
   * Get monitored anime series from Sonarr
   */
  async getMonitoredAnimeSeries(): Promise<SonarrSeries[]> {
    const allSeries = await this.getAllSeries()

    // Filter only anime series that are monitored
    const animeSeries = allSeries.filter(
      (show) => show.seriesType.toLowerCase() === 'anime' && show.monitored
    )

    return animeSeries
  }

  /**
   * Get root folders from Sonarr
   */
  async getRootFolders(): Promise<SonarrRootFolder[]> {
    this.ensureInitialized()
    this.ensureHealthy()

    try {
      const response = await axios.get<SonarrRootFolder[]>(`${this.sonarrUrl}/api/v3/rootfolder`, {
        headers: {
          'X-Api-Key': this.sonarrToken,
        },
      })

      return response.data
    } catch (error) {
      logger.error('SonarrService', 'Errore durante il recupero delle cartelle root', error)
      throw error
    }
  }

  /**
   * Get all tags from Sonarr
   */
  async getTags(): Promise<SonarrTag[]> {
    this.ensureInitialized()
    this.ensureHealthy()

    try {
      const response = await axios.get<SonarrTag[]>(`${this.sonarrUrl}/api/v3/tag`, {
        headers: {
          'X-Api-Key': this.sonarrToken,
        },
      })

      return response.data
    } catch (error) {
      logger.error('SonarrService', 'Errore durante il recupero dei tag', error)
      throw error
    }
  }

  /**
   * Test Sonarr connection and update health status
   */
  async testConnection(): Promise<boolean> {
    this.ensureInitialized()

    try {
      await axios.get(`${this.sonarrUrl}/api/v3/system/status`, {
        headers: {
          'X-Api-Key': this.sonarrToken,
        },
        timeout: 5000,
      })
      return true
    } catch (error) {
      logger.error('SonarrService', 'Test di connessione fallito', error)
      return false
    }
  }

  /**
   * Perform health check and update status
   */
  static async performHealthCheck(): Promise<boolean> {
    try {
      const enabled = (await Config.get<boolean>('sonarr_enabled')) ?? true
      const sonarrUrl = await Config.get('sonarr_url')
      const sonarrToken = await Config.get('sonarr_token')

      // Sonarr disabled or not configured: skip the connection test
      if (!enabled || !sonarrUrl || !sonarrToken) {
        SonarrService.healthy = false
        SonarrService.lastCheck = new Date()
        return false
      }

      const service = new SonarrService()
      await service.initialize()
      const isHealthy = await service.testConnection()

      SonarrService.healthy = isHealthy
      SonarrService.lastCheck = new Date()

      return isHealthy
    } catch (error) {
      logger.error('SonarrService', 'Healthcheck fallito', error)
      SonarrService.healthy = false
      SonarrService.lastCheck = new Date()
      return false
    }
  }

  /**
   * Get current health status
   */
  static getHealthStatus(): { healthy: boolean; lastCheck: Date | null } {
    return {
      healthy: SonarrService.healthy,
      lastCheck: SonarrService.lastCheck,
    }
  }

  /**
   * Invalidate health check cache (call after config changes)
   */
  static invalidateHealthCache(): void {
    SonarrService.lastCheck = null
    // Trigger immediate check
    SonarrService.performHealthCheck()
  }

  /**
   * Trigger a rescan/refresh for a specific series
   * This tells Sonarr to scan the series folder for new files
   * @returns The id of the queued command, to follow it with waitForCommand
   */
  async rescanSeries(seriesId: number): Promise<number> {
    this.ensureInitialized()
    this.ensureHealthy()

    try {
      const response = await axios.post<{ id: number }>(
        `${this.sonarrUrl}/api/v3/command`,
        {
          name: 'RescanSeries',
          seriesId: seriesId,
        },
        {
          headers: {
            'X-Api-Key': this.sonarrToken!,
          },
        }
      )
      return response.data.id
    } catch (error) {
      logger.error(
        'SonarrService',
        `Impossibile avviare la scansione`,
        error
      )
      throw new Error(
        `Failed to rescan series: ${error instanceof Error ? error.message : 'Unknown error'}`
      )
    }
  }

  /**
   * Wait until a Sonarr command reaches a final state
   * @returns The final status ("completed", "failed", ...) or "timeout"
   */
  async waitForCommand(commandId: number, options?: WaitForCommandOptions): Promise<string> {
    this.ensureInitialized()

    return waitForCommand(async () => {
      const response = await axios.get<{ status: string }>(
        `${this.sonarrUrl}/api/v3/command/${commandId}`,
        {
          headers: {
            'X-Api-Key': this.sonarrToken!,
          },
        }
      )
      return response.data.status
    }, options)
  }

  /**
   * Edit an episode file, without renaming or moving it.
   * Sonarr's bulk endpoint ignores the fields that are not sent, so everything
   * not listed in `changes` (e.g. the detected quality) is kept.
   */
  async editEpisodeFile(episodeFileId: number, changes: SonarrEpisodeFileChanges): Promise<void> {
    this.ensureInitialized()
    this.ensureHealthy()

    // Request body with the API field names; undefined fields are left out by JSON.stringify
    const episodeFile = {
      id: episodeFileId,
      releaseGroup: changes.releaseGroup,
      languages: changes.languages,
      quality: changes.quality,
      sceneName: changes.sceneName,
      indexerFlags: changes.indexerFlags,
      releaseType: changes.releaseType,
    }

    try {
      await axios.put(`${this.sonarrUrl}/api/v3/episodefile/bulk`, [episodeFile], {
        headers: {
          'X-Api-Key': this.sonarrToken!,
        },
      })
    } catch (error) {
      throw new Error(
        `Failed to edit episode file: ${error instanceof Error ? error.message : 'Unknown error'}`
      )
    }
  }

  /**
   * Trigger a rename for a specific episode file
   * This tells Sonarr to rename the episode file according to the naming scheme
   * @param fileId - The episode file ID from Sonarr
   */
  async renameEpisodeFile(episode: SonarrEpisode): Promise<number> {
    this.ensureInitialized()
    this.ensureHealthy()

    try {
      if (!episode.episodeFileId) {
        throw new Error(
          `${episode.title} S${episode.seasonNumber}E${episode.episodeNumber} does not have a valid file ID`
        )
      }

      const response = await axios.post<{ id: number }>(
        `${this.sonarrUrl}/api/v3/command`,
        {
          name: 'RenameFiles',
          seriesId: episode.seriesId,
          files: [episode.episodeFileId],
        },
        {
          headers: {
            'X-Api-Key': this.sonarrToken!,
          },
        }
      )
      return response.data.id
    } catch (error) {
      throw new Error(
        `Failed to rename file: ${error instanceof Error ? error.message : 'Unknown error'}`
      )
    }
  }
}

// Export a singleton instance
let sonarrServiceInstance: SonarrService | null = null

export function getSonarrService(): SonarrService {
  if (!sonarrServiceInstance) {
    sonarrServiceInstance = new SonarrService()
  }
  return sonarrServiceInstance
}
