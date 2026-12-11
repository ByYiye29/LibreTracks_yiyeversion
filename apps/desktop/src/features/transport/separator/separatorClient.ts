/**
 * Cliente mínimo de la API v1 del separador de secuencias
 * (https://github.com/ByYiye29/separador_secuencias_xyiye).
 *
 * Solo lo que usa "Separar canción en pistas": comprobar el servidor, subir la
 * canción, seguir el trabajo y cancelarlo. La descarga del `.ltpkg` la hace el
 * backend (`separatorDownloadPackage`), que la escribe directo a disco.
 */

export type SeparatorMode = "max" | "fast";
export type SeparatorPreset = "libretracks" | "secuencias" | "karaoke" | "todo";
export type SeparatorJobStatus = "queued" | "running" | "done" | "error" | "canceled";

export type SeparatorStage = {
  key: string;
  label: string;
  status: "pending" | "running" | "done" | "error";
  progress?: number;
  started_at?: number;
  ended_at?: number;
};

/** Una pista del resultado (`stems` de un trabajo terminado). */
export type SeparatorStem = {
  key: string;
  label: string;
  name?: string;
  group: string;
  color?: string;
  kind?: "stem" | "combined" | "extra";
  silent?: boolean;
  rms_db?: number;
  /** MP3 ligero para escuchar. */
  preview_url: string;
  /** JSON `{ peaks: number[] }` con la forma de onda. */
  peaks_url: string;
};

export type SeparatorJob = {
  id: string;
  title: string;
  duration?: number;
  stems?: SeparatorStem[];
  status: SeparatorJobStatus;
  /** 0..1 */
  progress: number;
  queue_position: number;
  device?: string;
  stages: SeparatorStage[];
  error: string | null;
  ltpkg_url?: string;
};

export type SeparatorInfo = {
  version: string;
  device: string;
  precision: string;
  auth_required: boolean;
  libretracks?: { package: boolean };
  /** Se enciende al pedirle algo y LibreTracks la apaga al terminar (Modal). */
  power?: { on_demand: boolean };
  /** Anuncios IA de la voz guía (cuaderno «Separador_Voz_IA»). */
  voice_cues?: { enabled: boolean; languages: string[]; max_chars: number };
  /** Descarga de YouTube en el separador (para el móvil). */
  youtube?: { enabled: boolean };
};

/** Una descarga de YouTube hecha por el separador (`/youtube/{id}`). */
export type SeparatorYoutube = {
  id: string;
  status: "queued" | "running" | "done" | "error";
  /** 0..1 */
  progress: number;
  stage?: string;
  title?: string;
  file_name?: string;
  file_url?: string;
  error: string | null;
};

/** Un anuncio IA de la voz guía mientras se crea (`/voice-cues/{id}`). */
export type SeparatorVoiceCue = {
  id: string;
  text: string;
  lang: string;
  status: "queued" | "running" | "done" | "error";
  /** 0..1 */
  progress: number;
  /** Qué está haciendo («Generando toma 2 de 4»…). */
  stage?: string;
  error: string | null;
  audio_url?: string;
};

export type SeparatorJobOptions = {
  mode?: SeparatorMode;
  names?: "es" | "en";
  title?: string;
  /** "flac": misma calidad, ~la mitad de peso. Sin él, el del preset (WAV 24 bits). */
  format?: "flac";
  /** Guardar en mono las pistas que ya son mono (suenan igual, pesan la mitad en WAV). */
  auto_mono?: boolean;
} & Partial<SeparatorSelection>;

/** Pistas elegidas tras el análisis (claves del separador). */
export type SeparatorSelection = {
  /** Pistas normales y derivadas: `kick`, `bass`, `overhead_l`… */
  stems: string[];
  /** Grupos completos en una pista: `drums_all`, `keys_all`… */
  combined: string[];
  /** Instrumentos extra: `x_violin`, `x_trumpet`… */
  extras_list: string[];
};

/** Una pista que se puede elegir: un grupo completo, una pieza o un instrumento extra. */
export type SeparatorChoiceItem = {
  key: string;
  kind: "stem" | "combined" | "extra";
  label: string;
  hint?: string;
  /** dB relativos a la mezcla (null si no se pudo medir). */
  level_db: number | null;
  /** «fuerte», «medio», «poco», «casi nada» o «?». */
  level: string;
  suggested: boolean;
};

export type SeparatorChoiceGroup = {
  key: string;
  label: string;
  level: string;
  level_db: number | null;
  /** La pista del grupo completo (o null si el grupo no tiene). */
  whole: SeparatorChoiceItem | null;
  items: SeparatorChoiceItem[];
};

/** Análisis previo de una canción: qué suena y cuánto, por grupos. */
export type SeparatorAnalysis = {
  id: string;
  status: "queued" | "running" | "done" | "error";
  /** 0..1 */
  progress?: number;
  duration?: number;
  groups?: SeparatorChoiceGroup[];
  error?: string | null;
};

export class SeparatorError extends Error {
  constructor(
    message: string,
    /** 0 = no hubo respuesta (servidor apagado, dirección mal escrita, CORS). */
    readonly status: number,
  ) {
    super(message);
    this.name = "SeparatorError";
  }
}

/** Avance de una subida: bytes enviados y total. */
export type UploadProgress = (sent: number, total: number) => void;

/** Lee `detail` de una respuesta de error del separador. */
function errorDetail(status: number, text: string): string {
  try {
    const body = JSON.parse(text) as { detail?: unknown };
    if (typeof body.detail === "string") return body.detail;
  } catch {
    // sin cuerpo JSON
  }
  return `HTTP ${status}`;
}

/**
 * POST de un formulario con el avance de la subida (fetch no lo da). Con una
 * canción grande y una conexión lenta, subirla puede tardar minutos: así la
 * ventana muestra cuánto va en vez de quedarse en 0 %.
 */
export function postWithProgress<T>(
  url: string,
  body: FormData,
  token: string | undefined,
  onProgress: UploadProgress,
  signal?: AbortSignal,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const abort = () => xhr.abort();
    const done = () => signal?.removeEventListener("abort", abort);
    xhr.open("POST", url);
    if (token) xhr.setRequestHeader("Authorization", `Bearer ${token}`);
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) onProgress(event.loaded, event.total);
    };
    xhr.onload = () => {
      done();
      if (xhr.status < 200 || xhr.status >= 300) {
        reject(new SeparatorError(errorDetail(xhr.status, xhr.responseText), xhr.status));
        return;
      }
      try {
        resolve(JSON.parse(xhr.responseText) as T);
      } catch (error) {
        reject(new SeparatorError(String(error), xhr.status));
      }
    };
    xhr.onerror = () => {
      done();
      reject(new SeparatorError("TypeError: Failed to fetch", 0));
    };
    xhr.ontimeout = xhr.onerror;
    xhr.onabort = () => {
      done();
      reject(new DOMException("Aborted", "AbortError"));
    };
    if (signal?.aborted) {
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }
    signal?.addEventListener("abort", abort);
    xhr.send(body);
  });
}

/** Una subida cortada (sin respuesta, o el servidor recibió el archivo a medias) se reintenta. */
const UPLOAD_ATTEMPTS = 3;
const retryableUpload = (error: unknown) =>
  error instanceof SeparatorError && (error.status === 0 || error.status === 400);

export class SeparatorClient {
  constructor(
    readonly baseUrl: string,
    readonly token?: string,
  ) {}

  /** URL absoluta de una ruta de la API (`/jobs/…`) o de una que ya empiece por `/api/`. */
  url(path: string): string {
    return this.baseUrl + (path.startsWith("/api/") ? path : `/api/v1${path}`);
  }

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const headers = new Headers(init.headers);
    if (this.token) headers.set("Authorization", `Bearer ${this.token}`);
    let response: Response;
    try {
      response = await fetch(this.url(path), { ...init, headers });
    } catch (error) {
      throw new SeparatorError(String(error), 0);
    }
    if (!response.ok) {
      let detail = `HTTP ${response.status}`;
      try {
        const body = (await response.json()) as { detail?: unknown };
        if (typeof body.detail === "string") detail = body.detail;
      } catch {
        // sin cuerpo JSON
      }
      throw new SeparatorError(detail, response.status);
    }
    return (await response.json()) as T;
  }

  /**
   * Sube un formulario con su avance. Si la subida se corta, la repite (hasta
   * 3 intentos) y avisa con `onRetry`. Sin `onProgress` (o en las pruebas) va
   * por `fetch`.
   */
  private async upload<T>(
    path: string,
    form: FormData,
    signal?: AbortSignal,
    onProgress?: UploadProgress,
    onRetry?: (attempt: number) => void,
  ): Promise<T> {
    const useXhr = Boolean(onProgress) && typeof XMLHttpRequest !== "undefined" && import.meta.env.MODE !== "test";
    for (let attempt = 1; ; attempt += 1) {
      try {
        return useXhr && onProgress
          ? await postWithProgress<T>(this.url(path), form, this.token, onProgress, signal)
          : await this.request<T>(path, { method: "POST", body: form, signal });
      } catch (error) {
        if (signal?.aborted || attempt >= UPLOAD_ATTEMPTS || !retryableUpload(error)) throw error;
        onRetry?.(attempt + 1);
        await new Promise((resolve) => setTimeout(resolve, 2000 * attempt));
        if (signal?.aborted) throw error;
      }
    }
  }

  info(signal?: AbortSignal): Promise<SeparatorInfo> {
    return this.request("/info", { signal });
  }

  /** Pide apagar la máquina (solo bajo demanda, p. ej. Modal; no se apaga con algo en marcha). */
  shutdown(): Promise<{ stopping: boolean; reason?: string }> {
    return this.request("/shutdown", { method: "POST" });
  }

  createJob(
    file: Blob,
    fileName: string,
    preset: SeparatorPreset,
    options: SeparatorJobOptions,
    signal?: AbortSignal,
    onProgress?: UploadProgress,
    onRetry?: (attempt: number) => void,
  ): Promise<{ id: string }> {
    const form = new FormData();
    form.append("file", file, fileName);
    form.append("preset", preset);
    form.append("options", JSON.stringify(options));
    return this.upload("/jobs", form, signal, onProgress, onRetry);
  }

  /** Separa la canción de un análisis previo (ya está en el separador: no se sube otra vez). */
  createJobFromAnalysis(
    analysisId: string,
    preset: SeparatorPreset,
    options: SeparatorJobOptions,
    signal?: AbortSignal,
  ): Promise<{ id: string }> {
    const form = new FormData();
    form.append("analysis_id", analysisId);
    form.append("preset", preset);
    form.append("options", JSON.stringify(options));
    return this.request("/jobs", { method: "POST", body: form, signal });
  }

  /** Sube la canción para analizar qué suena antes de elegir pistas. */
  createAnalysis(
    file: Blob,
    fileName: string,
    mode: SeparatorMode,
    signal?: AbortSignal,
    onProgress?: UploadProgress,
    onRetry?: (attempt: number) => void,
  ): Promise<{ id: string }> {
    const form = new FormData();
    form.append("file", file, fileName);
    form.append("mode", mode);
    return this.upload("/analyses", form, signal, onProgress, onRetry);
  }

  getAnalysis(id: string, signal?: AbortSignal): Promise<SeparatorAnalysis> {
    return this.request(`/analyses/${encodeURIComponent(id)}`, { signal });
  }

  getJob(id: string, signal?: AbortSignal): Promise<SeparatorJob> {
    return this.request(`/jobs/${encodeURIComponent(id)}`, { signal });
  }

  /** Crea un anuncio de la voz guía de LibreTracks con IA a partir de un texto. */
  createVoiceCue(text: string, lang: string, signal?: AbortSignal): Promise<{ id: string }> {
    const form = new FormData();
    form.append("text", text);
    form.append("lang", lang);
    return this.request("/voice-cues", { method: "POST", body: form, signal });
  }

  getVoiceCue(id: string, signal?: AbortSignal): Promise<SeparatorVoiceCue> {
    return this.request(`/voice-cues/${encodeURIComponent(id)}`, { signal });
  }

  /** Que el separador descargue de YouTube (el móvil no puede): audio (WAV u original) o video MP4. */
  createYoutube(
    url: string,
    kind: "audio" | "video",
    height: number,
    wav: boolean,
    signal?: AbortSignal,
  ): Promise<{ id: string }> {
    const form = new FormData();
    form.append("url", url);
    form.append("kind", kind);
    form.append("height", String(height));
    form.append("wav", String(wav));
    return this.request("/youtube", { method: "POST", body: form, signal });
  }

  getYoutube(id: string, signal?: AbortSignal): Promise<SeparatorYoutube> {
    return this.request(`/youtube/${encodeURIComponent(id)}`, { signal });
  }

  cancelJob(id: string): Promise<unknown> {
    return this.request(`/jobs/${encodeURIComponent(id)}/cancel`, { method: "POST" });
  }

  /**
   * URL para un `<audio>` o un `fetch` sin cabeceras: el separador acepta la
   * clave también como `?token=`.
   */
  mediaUrl(path: string): string {
    const url = this.url(path);
    if (!this.token) return url;
    return `${url}${url.includes("?") ? "&" : "?"}token=${encodeURIComponent(this.token)}`;
  }

  /** Forma de onda de una pista (0..1, unos 1200 valores). */
  async peaks(stem: Pick<SeparatorStem, "peaks_url">): Promise<number[]> {
    const body = await this.request<{ peaks?: unknown }>(stem.peaks_url);
    return Array.isArray(body.peaks) ? body.peaks.map((value) => Number(value) || 0) : [];
  }

  /** Paquete de canción de LibreTracks con todas las pistas. */
  packageUrl(job: Pick<SeparatorJob, "id" | "ltpkg_url">): string {
    return this.url(job.ltpkg_url ?? `/jobs/${encodeURIComponent(job.id)}/libretracks.ltpkg`);
  }
}
