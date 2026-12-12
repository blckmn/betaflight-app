/*
 * This file is part of Betaflight.
 *
 * Betaflight is free software. You can redistribute this software
 * and/or modify this software under the terms of the GNU General
 * Public License as published by the Free Software Foundation,
 * either version 3 of the License, or (at your option) any later
 * version.
 *
 * Betaflight is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.
 *
 * See the GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public
 * License along with this software.
 *
 * If not, see <http://www.gnu.org/licenses/>.
 */

import LoginApi from "./LoginApi";
import { i18n } from "./localization";

/**
 * Client for Betaflight's preflight data service, which serves weather, space weather, elevation,
 * terrain, obstacles and IP location in its own format, so the app never depends on a data provider
 * directly. Each response carries the credit its source requires.
 */

export const PREFLIGHT_API_URL = "https://preflight.betaflight.com";
const TIMEOUT_MS = 15_000;
const TOKEN_WAIT_MS = 5_000;

export type WeatherCondition =
    | "unknown"
    | "clearSky"
    | "mainlyClear"
    | "partlyCloudy"
    | "overcast"
    | "fog"
    | "rimeFog"
    | "lightDrizzle"
    | "moderateDrizzle"
    | "denseDrizzle"
    | "lightFreezingDrizzle"
    | "denseFreezingDrizzle"
    | "slightRain"
    | "moderateRain"
    | "heavyRain"
    | "lightFreezingRain"
    | "heavyFreezingRain"
    | "slightSnow"
    | "moderateSnow"
    | "heavySnow"
    | "snowGrains"
    | "slightRainShowers"
    | "moderateRainShowers"
    | "violentRainShowers"
    | "slightSnowShowers"
    | "heavySnowShowers"
    | "thunderstorm"
    | "thunderstormSlightHail"
    | "thunderstormHeavyHail";

/** Absent values are omitted from the JSON, so every reading may be undefined. */
export interface WeatherReport {
    location: { lat: number; lon: number; timezone?: string; utcOffsetSeconds?: number };
    current?: {
        time: string;
        temperature?: number;
        humidity?: number;
        dewPoint?: number;
        apparentTemperature?: number;
        precipitation?: number;
        rain?: number;
        windSpeed?: number;
        windDirection?: number;
        windGusts?: number;
        cloudCover?: number;
        visibility?: number;
        pressureMsl?: number;
        isDay?: boolean;
        condition: WeatherCondition;
    };
    hourly?: {
        time: string;
        windSpeed10m?: number;
        windSpeed80m?: number;
        windSpeed120m?: number;
        windGusts?: number;
        precipitationProbability?: number;
        visibility?: number;
        cloudCover?: number;
        temperature?: number;
        dewPoint?: number;
    }[];
    daily?: {
        date: string;
        condition: WeatherCondition;
        temperatureMax?: number;
        temperatureMin?: number;
        windSpeedMax?: number;
        windGustsMax?: number;
        precipitationProbabilityMax?: number;
        sunrise?: string;
        sunset?: string;
        daylightDuration?: number;
        uvIndexMax?: number;
    }[];
    attribution: string;
}

export interface SpaceWeatherReport {
    kp?: number;
    kpTime?: string;
    scales?: { geomagnetic?: number; solarRadiation?: number; radioBlackout?: number };
    attribution: string;
}

export interface ElevationReport {
    elevation: number;
    attribution: string;
}

export interface TerrainReport {
    launch: number;
    distances: number[];
    rays: number[][];
    attribution: string;
}

export type ObstacleKind = "powerLine" | "windTurbine" | "mast" | "aerialway";

export interface ObstacleReport {
    radius: number;
    items: { id: string; kind: ObstacleKind; name?: string; distance: number; height?: number; voltage?: number }[];
    dataDate: string;
    attribution: string;
}

export interface IpLocationReport {
    lat: number;
    lon: number;
    city?: string;
    countryCode?: string;
    attribution: string;
}

export class PreflightApiError extends Error {
    constructor(
        readonly status: number,
        message: string,
    ) {
        super(message);
        this.name = "PreflightApiError";
    }
}

type AccessTokenSource = Pick<LoginApi, "getAccessToken">;

/** The app's language as a BCP 47 tag, e.g. "pt-BR", so the service can answer in it. */
function appLanguage(): string {
    return (i18n.getCurrentLocale() || "en").replaceAll("_", "-");
}

export default class PreflightApi {
    constructor(
        private readonly loginApi: AccessTokenSource | null = new LoginApi(),
        private readonly language: () => string = appLanguage,
    ) {}

    weather(lat: number, lon: number): Promise<WeatherReport> {
        return this.get("/v1/weather", { lat, lon });
    }

    spaceWeather(): Promise<SpaceWeatherReport> {
        return this.get("/v1/space-weather");
    }

    elevation(lat: number, lon: number): Promise<ElevationReport> {
        return this.get("/v1/elevation", { lat, lon });
    }

    terrain(lat: number, lon: number): Promise<TerrainReport> {
        return this.get("/v1/terrain", { lat, lon });
    }

    /** @param reload  bypass the HTTP cache, e.g. for a retry. */
    obstacles(lat: number, lon: number, reload = false): Promise<ObstacleReport> {
        return this.get("/v1/obstacles", { lat, lon }, reload);
    }

    /** The caller's approximate location from its IP address, or null when there is none. */
    async ipLocation(): Promise<IpLocationReport | null> {
        try {
            return await this.get<IpLocationReport>("/v1/ip-location");
        } catch (err) {
            if (err instanceof PreflightApiError && err.status === 404) {
                return null;
            }
            throw err;
        }
    }

    private async get<T>(path: string, query?: Record<string, number>, reload = false): Promise<T> {
        const url = new URL(path, PREFLIGHT_API_URL);
        for (const [name, value] of Object.entries(query ?? {})) {
            url.searchParams.set(name, value.toFixed(5));
        }
        const cache: RequestCache = reload ? "reload" : "default";
        const token = await this.accessToken();
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
        try {
            let response = await this.send(url, cache, token, controller.signal);
            // A token the service refuses (expired or revoked) shouldn't cost the user their data.
            if (response.status === 401 && token) {
                response = await this.send(url, cache, null, controller.signal);
            }
            if (!response.ok) {
                const body = await response.json().catch(() => null);
                throw new PreflightApiError(
                    response.status,
                    body?.error ?? `Preflight service error: ${response.status}`,
                );
            }
            return (await response.json()) as T;
        } catch (err) {
            if (controller.signal.aborted) {
                throw new Error("Preflight service request timed out");
            }
            throw err;
        } finally {
            clearTimeout(timer);
        }
    }

    /** The access token when signed in, or null so the lookup goes anonymously if login is slow or failing. */
    private async accessToken(): Promise<string | null> {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const gaveUp = new Promise<null>((resolve) => {
            timer = setTimeout(() => resolve(null), TOKEN_WAIT_MS);
        });
        try {
            const token = this.loginApi?.getAccessToken().catch(() => null) ?? null;
            return (await Promise.race([token, gaveUp])) ?? null;
        } finally {
            clearTimeout(timer);
        }
    }

    private send(url: URL, cache: RequestCache, token: string | null, signal: AbortSignal): Promise<Response> {
        return fetch(url, {
            cache,
            signal,
            headers: {
                "Accept-Language": this.language(),
                ...(token ? { Authorization: `Bearer ${token}` } : {}),
            },
        });
    }
}

export const preflightApi = new PreflightApi();
