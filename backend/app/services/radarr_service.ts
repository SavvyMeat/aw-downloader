import { axios } from '#services/http_clients'
import Config from '#models/config'
import { logger } from '#services/logger_service'
import { DateTime } from 'luxon'
import cache from '@adonisjs/cache/services/main'
import { waitForCommand, type WaitForCommandOptions } from '../helpers/arr_command.js'

export interface RadarrStatistics {
  movieFileCount: number
  sizeOnDisk?: number
}

export interface RadarrMovie {
  id: number
  title: string
  path: string
  alternateTitles: Array<{ title: string; sourceType: string }>
  overview: string
  status: string
  monitored: boolean
  year: number
  studio: string
  genres: string[]
  tags: number[]
  images: Array<{ coverType: string; url: string; remoteUrl: string }>
  statistics: RadarrStatistics
  hasFile: boolean
  movieFile?: {
    id: number
    relativePath: string
    path: string
    size: number
    dateAdded: string
    quality: {
      quality: {
        id: number
        name: string
        resolution: number
      }
    }
  }
  inCinemas?: string
  physicalRelease?: string
  digitalRelease?: string
  minimumAvailability: string
  isAvailable: boolean
}

export interface RadarrLanguage {
  id: number
  name?: string
}

export interface RadarrQualityModel {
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

/**
 * Movie file fields that Radarr allows to change (PUT /api/v3/moviefile/bulk).
 * Every field is optional: only the ones that are set are changed.
 */
export interface RadarrMovieFileChanges {
  releaseGroup?: string
  /** Radarr drops the "Any" and "Original" languages */
  languages?: RadarrLanguage[]
  quality?: RadarrQualityModel
  /** Applied by Radarr only if it looks like a scene release title */
  sceneName?: string
  edition?: string
  indexerFlags?: number
}

export interface RadarrWantedRecord {
  id: number
  title: string
  inCinemas?: string
  physicalRelease?: string
  digitalRelease?: string
  monitored: boolean
  isAvailable: boolean
  tags: number[]
}

export interface RadarrWantedResponse {
  records: RadarrWantedRecord[]
  totalRecords: number
}

export interface RadarrRootFolder {
  id: number
  path: string
  accessible: boolean
  freeSpace: number
  totalSpace: number
  unmappedFolders?: Array<{ name: string; path: string }>
}

export interface RadarrTag {
  id: number
  label: string
}

export interface RadarrReleaseDateInfo {
  hasValidReleaseDate: boolean
  releaseDate: string | null
  releaseType: 'cinema' | 'physical' | 'digital' | null
}

export class RadarrService {
  private radarrUrl: string | null = null
  private radarrToken: string | null = null
  private static healthy: boolean = false
  private static lastCheck: Date | null = null

  /**
   * Initialize the service with Radarr configuration
   * This should be called before making any API requests
   */
  async initialize(): Promise<void> {
    this.radarrUrl = await Config.get('radarr_url')
    this.radarrToken = await Config.get('radarr_token')

    if (!this.radarrUrl || !this.radarrToken) {
      throw new Error('Radarr URL or API token not configured')
    }
    this.radarrUrl = this.radarrUrl.replace(/\/+$/, '')
  }

  /**
   * Check if the service is initialized
   */
  private ensureInitialized(): void {
    if (!this.radarrUrl || !this.radarrToken) {
      throw new Error('RadarrService not initialized. Call initialize() first.')
    }
  }

  /**
   * Check if Radarr is healthy before making requests
   */
  private ensureHealthy(): void {
    if (!RadarrService.healthy) {
      throw new Error('Radarr is currently unavailable. Please check your configuration.')
    }
  }

  /**
   * Get a single movie by ID
   * @param movieId - The Radarr movie ID
   * @returns The movie data
   */
  async getMovieById(movieId: number): Promise<RadarrMovie> {
    this.ensureInitialized()
    this.ensureHealthy()

    try {
      const response = await axios.get<RadarrMovie>(`${this.radarrUrl}/api/v3/movie/${movieId}`, {
        headers: {
          'X-Api-Key': this.radarrToken,
        },
      })

      return response.data
    } catch (error) {
      logger.error('RadarrService', `Errore durante il recupero del film`, error)
      throw error
    }
  }

  /**
   * Get all movies from Radarr
   */
  async getAllMovies(): Promise<RadarrMovie[]> {
    this.ensureInitialized()
    this.ensureHealthy()

    try {
      const response = await axios.get<RadarrMovie[]>(`${this.radarrUrl}/api/v3/movie`, {
        headers: {
          'X-Api-Key': this.radarrToken,
        },
      })

      return response.data
    } catch (error) {
      logger.error('RadarrService', 'Errore durante il recupero dei film', error)
      throw error
    }
  }

  /**
   * Fetch wanted/missing movies from Radarr
   */
  async getWantedMissingMovies(
    pageSize: number = 100,
    sortKey: string = 'digitalRelease',
    sortDirection: 'ascending' | 'descending' = 'descending',
    page: number = 1
  ): Promise<RadarrWantedResponse> {
    this.ensureInitialized()

    try {
      const response = await axios.get<RadarrWantedResponse>(
        `${this.radarrUrl}/api/v3/wanted/missing`,
        {
          headers: {
            'X-Api-Key': this.radarrToken,
          },
          params: {
            page,
            pageSize,
            sortKey,
            sortDirection,
            monitored: true,
          },
        }
      )

      return response.data
    } catch (error) {
      logger.error('RadarrService', 'Errore durante il recupero dei film mancanti', error)
      throw error
    }
  }

  /**
   * Check if a movie has a valid release date
   * Results are cached for 5 minutes
   */
  async getMovieReleaseDateInfo(movieId: number): Promise<RadarrReleaseDateInfo> {
    this.ensureInitialized()

    const cacheKey = `movie_release_date:${movieId}`

    try {
      // Try to get from cache first
      const cached = await cache.get({ key: cacheKey })
      if (cached !== null && cached !== undefined) {
        return cached as RadarrReleaseDateInfo
      }

      // Not in cache, fetch from API
      const movie = await this.getMovieById(movieId)

      let hasValidReleaseDate = false
      let releaseDate: string | null = null
      let releaseType: 'cinema' | 'physical' | 'digital' | null = null

      const now = DateTime.now()
      const twoWeeksFromNow = now.plus({ weeks: 2 })

      // Check cinema release first: AniList tends to store the theatrical release date,
      // so it gives the best match against the AniList/MAL air-date window
      if (movie.inCinemas) {
        const cinema = DateTime.fromISO(movie.inCinemas)
        if (cinema.isValid && cinema <= twoWeeksFromNow) {
          hasValidReleaseDate = true
          releaseDate = movie.inCinemas
          releaseType = 'cinema'
        }
      }

      // Then check physical release
      if (!hasValidReleaseDate && movie.physicalRelease) {
        const physical = DateTime.fromISO(movie.physicalRelease)
        if (physical.isValid && physical <= twoWeeksFromNow) {
          hasValidReleaseDate = true
          releaseDate = movie.physicalRelease
          releaseType = 'physical'
        }
      }

      // Finally check digital release
      if (!hasValidReleaseDate && movie.digitalRelease) {
        const digital = DateTime.fromISO(movie.digitalRelease)
        if (digital.isValid && digital <= twoWeeksFromNow) {
          hasValidReleaseDate = true
          releaseDate = movie.digitalRelease
          releaseType = 'digital'
        }
      }

      const response = { hasValidReleaseDate, releaseDate, releaseType }

      // Cache the result for 5 minutes
      await cache.set({ key: cacheKey, value: response, ttl: '5m' })

      return response
    } catch (error) {
      logger.error('RadarrService', `Errore durante il controllo della data di uscita`, error)
      return { hasValidReleaseDate: false, releaseDate: null, releaseType: null }
    }
  }

  /**
   * Get root folders from Radarr
   */
  async getRootFolders(): Promise<RadarrRootFolder[]> {
    this.ensureInitialized()
    this.ensureHealthy()

    try {
      const response = await axios.get<RadarrRootFolder[]>(`${this.radarrUrl}/api/v3/rootfolder`, {
        headers: {
          'X-Api-Key': this.radarrToken,
        },
      })

      return response.data
    } catch (error) {
      logger.error('RadarrService', 'Errore durante il recupero delle cartelle root', error)
      throw error
    }
  }

  /**
   * Get all tags from Radarr
   */
  async getTags(): Promise<RadarrTag[]> {
    this.ensureInitialized()
    this.ensureHealthy()

    try {
      const response = await axios.get<RadarrTag[]>(`${this.radarrUrl}/api/v3/tag`, {
        headers: {
          'X-Api-Key': this.radarrToken,
        },
      })

      return response.data
    } catch (error) {
      logger.error('RadarrService', 'Errore durante il recupero dei tag', error)
      throw error
    }
  }

  /**
   * Test Radarr connection and update health status
   */
  async testConnection(): Promise<boolean> {
    this.ensureInitialized()

    try {
      await axios.get(`${this.radarrUrl}/api/v3/system/status`, {
        headers: {
          'X-Api-Key': this.radarrToken,
        },
        timeout: 5000,
      })
      return true
    } catch (error) {
      logger.error('RadarrService', 'Test di connessione fallito', error)
      return false
    }
  }

  /**
   * Perform health check and update status
   */
  static async performHealthCheck(): Promise<boolean> {
    try {
      const enabled = (await Config.get<boolean>('radarr_enabled')) ?? false
      const radarrUrl = await Config.get('radarr_url')
      const radarrToken = await Config.get('radarr_token')

      // Radarr disabled or not configured: skip the connection test
      if (!enabled || !radarrUrl || !radarrToken) {
        RadarrService.healthy = false
        RadarrService.lastCheck = new Date()
        return false
      }

      const service = new RadarrService()
      await service.initialize()
      const isHealthy = await service.testConnection()

      RadarrService.healthy = isHealthy
      RadarrService.lastCheck = new Date()

      return isHealthy
    } catch (error) {
      logger.error('RadarrService', 'Healthcheck fallito', error)
      RadarrService.healthy = false
      RadarrService.lastCheck = new Date()
      return false
    }
  }

  /**
   * Get current health status
   */
  static getHealthStatus(): { healthy: boolean; lastCheck: Date | null } {
    return {
      healthy: RadarrService.healthy,
      lastCheck: RadarrService.lastCheck,
    }
  }

  /**
   * Invalidate health check cache (call after config changes)
   */
  static invalidateHealthCache(): void {
    RadarrService.lastCheck = null
    // Trigger immediate check
    RadarrService.performHealthCheck()
  }

  /**
   * Trigger a rescan/refresh for a specific movie
   * This tells Radarr to scan the movie folder for new files
   * @returns The id of the queued command, to follow it with waitForCommand
   */
  async rescanMovie(movieId: number): Promise<number> {
    this.ensureInitialized()
    this.ensureHealthy()

    try {
      const response = await axios.post<{ id: number }>(
        `${this.radarrUrl}/api/v3/command`,
        {
          name: 'RescanMovie',
          movieId: movieId,
        },
        {
          headers: {
            'X-Api-Key': this.radarrToken!,
          },
        }
      )
      return response.data.id
    } catch (error) {
      logger.error('RadarrService', `Impossibile avviare la scansione del film`, error)
      throw new Error(
        `Failed to rescan movie: ${error instanceof Error ? error.message : 'Unknown error'}`
      )
    }
  }

  /**
   * Wait until a Radarr command reaches a final state
   * @returns The final status ("completed", "failed", ...) or "timeout"
   */
  async waitForCommand(commandId: number, options?: WaitForCommandOptions): Promise<string> {
    this.ensureInitialized()

    return waitForCommand(async () => {
      const response = await axios.get<{ status: string }>(
        `${this.radarrUrl}/api/v3/command/${commandId}`,
        {
          headers: {
            'X-Api-Key': this.radarrToken!,
          },
        }
      )
      return response.data.status
    }, options)
  }

  /**
   * Edit a movie file, without renaming or moving it.
   * Radarr's bulk endpoint ignores the fields that are not sent, so everything
   * not listed in `changes` (e.g. the detected quality) is kept.
   */
  async editMovieFile(movieFileId: number, changes: RadarrMovieFileChanges): Promise<void> {
    this.ensureInitialized()
    this.ensureHealthy()

    // Request body with the API field names; undefined fields are left out by JSON.stringify
    const movieFile = {
      id: movieFileId,
      releaseGroup: changes.releaseGroup,
      languages: changes.languages,
      quality: changes.quality,
      sceneName: changes.sceneName,
      edition: changes.edition,
      indexerFlags: changes.indexerFlags,
    }

    try {
      await axios.put(`${this.radarrUrl}/api/v3/moviefile/bulk`, [movieFile], {
        headers: {
          'X-Api-Key': this.radarrToken!,
        },
      })
    } catch (error) {
      throw new Error(
        `Failed to edit movie file: ${error instanceof Error ? error.message : 'Unknown error'}`
      )
    }
  }

  /**
   * Trigger a rename for a specific movie file
   * This tells Radarr to rename the movie file according to the naming scheme
   * @param movieId - The movie ID from Radarr
   */
  async renameMovieFile(movie: RadarrMovie): Promise<number> {
    this.ensureInitialized()
    this.ensureHealthy()

    try {
      if (!movie.movieFile?.id) {
        throw new Error(`${movie.title} (${movie.year}) does not have a valid file ID`)
      }

      const response = await axios.post<{ id: number }>(
        `${this.radarrUrl}/api/v3/command`,
        {
          name: 'RenameFiles',
          movieId: movie.id,
          files: [movie.movieFile.id],
        },
        {
          headers: {
            'X-Api-Key': this.radarrToken!,
          },
        }
      )
      return response.data.id
    } catch (error) {
      throw new Error(
        `Failed to rename movie file: ${error instanceof Error ? error.message : 'Unknown error'}`
      )
    }
  }
}

// Export a singleton instance
let radarrServiceInstance: RadarrService | null = null

export function getRadarrService(): RadarrService {
  if (!radarrServiceInstance) {
    radarrServiceInstance = new RadarrService()
  }
  return radarrServiceInstance
}
