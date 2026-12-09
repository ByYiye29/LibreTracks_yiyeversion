import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { create } from "zustand";
import type { LibraryAssetSummary } from "@libretracks/shared/models";

import {
  importAudioFilesFromPaths,
  importVideoFiles,
  isMobileApp,
  youtubeDownloadFromSeparator,
  listenToYoutubeProgress,
  youtubeDownloadAudio,
  youtubeDownloadVerified,
  youtubeDownloadVideo,
  youtubePrepareTools,
  youtubeReadFile,
  youtubeSaveTo,
  youtubeToolsStatus,
  type YoutubeDownloadResult,
  type YoutubeProgress,
} from "../desktopApi";
import { openSeparatorWith } from "../separator/separatorStore";
import { SeparatorClient } from "../separator/separatorClient";
import { readSeparatorPrefs } from "../separator/separatorFlow";
import { isModalAddress, releaseSeparator, wakeSeparator } from "../separator/separatorPower";

/**
 * Móvil: yt-dlp no corre en el teléfono, así que lo descarga el separador (Modal) y
 * el teléfono recibe el archivo. Misma calidad que en la computadora.
 */
async function downloadThroughSeparator(
  url: string,
  video: boolean,
  height: number,
  wav: boolean,
): Promise<YoutubeDownloadResult> {
  const prefs = readSeparatorPrefs();
  if (isModalAddress(prefs.url) && !prefs.token) throw new Error("needKey");
  const setProgress = (progress: YoutubeProgress) => {
    const { phase, setPhase } = useYoutubeStore.getState();
    if (phase.kind === "working") setPhase({ kind: "working", progress });
  };
  const info = await wakeSeparator(prefs.url, prefs.token || undefined, (seconds) =>
    setProgress({ stage: "tools", percent: -1, detail: `${seconds} s` }),
  );
  if (!info.youtube?.enabled) throw new Error("noYoutube");
  // Separadores de antes solo bajaban de YouTube: pedir que lo actualicen.
  const anySite = Boolean((info.youtube as { any_site?: boolean }).any_site);
  if (!anySite && !looksLikeYoutubeUrl(url)) throw new Error("onlyYoutube");
  const client = new SeparatorClient(prefs.url.replace(/\/+$/, ""), prefs.token || undefined);
  const { id } = await client.createYoutube(url, video ? "video" : "audio", height, wav);
  for (;;) {
    const state = await client.getYoutube(id);
    if (state.status === "error") throw new Error(state.error || "error");
    if (state.status === "done" && state.file_url && state.file_name) {
      const path = await youtubeDownloadFromSeparator(client.url(state.file_url), state.file_name, prefs.token || undefined);
      releaseSeparator(prefs.url, prefs.token || undefined);
      return {
        path,
        fileName: state.file_name,
        title: state.title || state.file_name.replace(/\.[^.]+$/, ""),
        converted: !video && wav,
      };
    }
    setProgress({
      stage: state.stage === "convert" ? "convert" : "download",
      percent: Math.round((state.progress ?? 0) * 100),
      detail: state.title ?? "",
    });
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }
}

export type YoutubePhase =
  | { kind: "idle" }
  | { kind: "working"; progress: YoutubeProgress | null }
  | {
      kind: "done";
      result: YoutubeDownloadResult;
      added: boolean;
      savedTo: string | null;
      /** Ya se preguntó dónde guardarla (al terminar o al volver a abrir). */
      asked: boolean;
    }
  | { kind: "error"; message: string };

/** Navegadores de los que se puede tomar la sesión ("" = ninguno). */
export const COOKIE_BROWSERS = ["", "firefox", "chrome", "edge", "safari", "brave", "opera", "vivaldi"] as const;
const BROWSER_KEY = "lt-youtube-browser";

function readBrowser(): string {
  try {
    const saved = localStorage.getItem(BROWSER_KEY) ?? "";
    return (COOKIE_BROWSERS as readonly string[]).includes(saved) ? saved : "";
  } catch {
    return "";
  }
}

/** Alturas de video que se ofrecen (la mejor que haya hasta esa). */
export const YOUTUBE_VIDEO_HEIGHTS = [2160, 1440, 1080, 720, 480] as const;

type YoutubeState = {
  /** La ventana se ve (minimizada, la descarga sigue igual). */
  open: boolean;
  url: string;
  wav: boolean;
  /** Descargar el video (MP4) en vez de solo el audio. */
  video: boolean;
  /** Calidad máxima del video. */
  height: number;
  /** Navegador del que tomar la sesión (Instagram…); "" = ninguno. */
  browser: string;
  /** yt-dlp ya se revisó/renovó en esta sesión de la app. */
  toolsChecked: boolean;
  toolsReady: boolean | null;
  /** ffmpeg (para unir imagen y sonido del video) ya está. */
  videoReady: boolean | null;
  phase: YoutubePhase;
  show: () => void;
  /** Cierra o minimiza la ventana; lo que esté en marcha sigue. */
  close: () => void;
  setUrl: (url: string) => void;
  setWav: (wav: boolean) => void;
  setVideo: (video: boolean) => void;
  setHeight: (height: number) => void;
  setBrowser: (browser: string) => void;
  setPhase: (phase: YoutubePhase) => void;
};

/**
 * La descarga vive aquí y no en la ventana: se puede minimizar y seguir
 * usando LibreTracks mientras baja. El panel de abajo a la derecha la muestra
 * y la vuelve a abrir.
 */
export const useYoutubeStore = create<YoutubeState>()((set) => ({
  open: false,
  url: "",
  wav: true,
  video: false,
  height: 1080,
  browser: readBrowser(),
  toolsChecked: false,
  toolsReady: null,
  videoReady: null,
  phase: { kind: "idle" },
  show: () => set({ open: true }),
  close: () => set({ open: false }),
  setUrl: (url) => set({ url }),
  setWav: (wav) => set({ wav }),
  setVideo: (video) => set({ video }),
  setHeight: (height) => set({ height }),
  setBrowser: (browser) => {
    try {
      localStorage.setItem(BROWSER_KEY, browser);
    } catch {
      // Sin almacenamiento: vale solo hasta cerrar la app.
    }
    set({ browser });
  },
  setPhase: (phase) => set({ phase }),
}));

export const openYoutubeDownload = () => useYoutubeStore.getState().show();

/** Un enlace de YouTube (watch, youtu.be, shorts, music). */
export function looksLikeYoutubeUrl(raw: string): boolean {
  try {
    const url = new URL(raw.trim());
    const host = url.hostname.toLowerCase().replace(/^www\./, "");
    return ["youtube.com", "m.youtube.com", "music.youtube.com", "youtu.be"].includes(host);
  } catch {
    return false;
  }
}

/**
 * Un enlace público de cualquier red (YouTube, TikTok, Instagram, Facebook, X,
 * SoundCloud, Vimeo…): http(s), con dominio y sin direcciones locales. Qué redes
 * se pueden leer lo decide yt-dlp al descargar.
 */
export function looksLikeMediaUrl(raw: string): boolean {
  const text = raw.trim();
  if (!text || text.length > 2048) return false;
  try {
    const url = new URL(text);
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    const host = url.hostname.toLowerCase().replace(/\.$/, "");
    if (!host.includes(".") || host.startsWith("[")) return false;
    if (/\.(local|localhost|internal|lan)$/.test(host)) return false;
    if (/^(127\.|10\.|192\.168\.|169\.254\.|0\.)/.test(host)) return false;
    if (/^172\.(1[6-9]|2\d|3[01])\./.test(host)) return false;
    return true;
  } catch {
    return false;
  }
}

/** Un enlace de TikTok (también los cortos de la app, vm./vt.). */
export function looksLikeTiktokUrl(raw: string): boolean {
  try {
    const host = new URL(raw.trim()).hostname.toLowerCase();
    return host === "tiktok.com" || host.endsWith(".tiktok.com");
  } catch {
    return false;
  }
}

/**
 * La red bloqueó la descarga o pide sesión: en la computadora se puede abrir
 * en una ventana para que la persona pase la verificación ella misma.
 */
export function canVerifyInWindow(message: string): boolean {
  if (isMobileApp) return false;
  return message.startsWith("login required") || /HTTP Error 403|Forbidden/i.test(message);
}

let progressListening = false;
async function listenProgressOnce() {
  if (progressListening) return;
  progressListening = true;
  try {
    await listenToYoutubeProgress((progress) => {
      const { phase, setPhase } = useYoutubeStore.getState();
      if (phase.kind === "working") setPhase({ kind: "working", progress });
    });
  } catch {
    progressListening = false;
  }
}

/** Pregunta en qué carpeta guardar el audio descargado y lo copia allí. */
export async function askWhereToSave(result: YoutubeDownloadResult): Promise<string | null> {
  const folder = await openDialog({ directory: true, multiple: false });
  if (typeof folder !== "string" || !folder) return null;
  return youtubeSaveTo(result.path, folder);
}

async function promptSave(result: YoutubeDownloadResult) {
  const savedTo = await askWhereToSave(result).catch(() => null);
  const phase = useYoutubeStore.getState().phase;
  if (savedTo && phase.kind === "done") useYoutubeStore.getState().setPhase({ ...phase, savedTo });
}

/**
 * La descarga entera, fuera de React: sigue aunque se minimice la ventana.
 * `inWindow`: abrir la página en una ventana para pasar uno mismo la
 * verificación de la red (TikTok…) y bajar con esa sesión.
 */
export async function startYoutubeDownload(options: { inWindow?: boolean } = {}): Promise<void> {
  const store = useYoutubeStore.getState();
  if (!looksLikeMediaUrl(store.url) || store.phase.kind === "working") return;
  store.setPhase({ kind: "working", progress: null });
  void listenProgressOnce();
  try {
    if (isMobileApp) {
      const result = await downloadThroughSeparator(store.url.trim(), store.video, store.height, store.wav);
      useYoutubeStore.getState().setPhase({ kind: "done", result, added: false, savedTo: null, asked: true });
      return;
    }
    const { toolsReady, videoReady, toolsChecked } = useYoutubeStore.getState();
    // Una vez por sesión aunque ya estén: así yt-dlp se renueva (las redes
    // cambian seguido y una versión vieja deja de bajar de TikTok o Instagram).
    // ffmpeg también para «Abrir en ventana»: TikTok da el audio en HE-AAC y
    // ffmpeg lo pasa a WAV a su calidad completa.
    const needFfmpeg = store.video || Boolean(options.inWindow);
    if (!toolsReady || !toolsChecked || (needFfmpeg && !videoReady)) {
      const status = await youtubePrepareTools(needFfmpeg);
      useYoutubeStore.setState({ toolsReady: true, toolsChecked: true, videoReady: Boolean(status.ffmpeg) || videoReady });
    }
    const browser = store.browser || null;
    const result =
      options.inWindow && !isMobileApp
        ? await youtubeDownloadVerified(store.url.trim(), store.video, store.wav, store.height)
        : store.video
          ? await youtubeDownloadVideo(store.url.trim(), store.height, browser)
          : await youtubeDownloadAudio(store.url.trim(), store.wav, browser);
    const open = useYoutubeStore.getState().open;
    useYoutubeStore.getState().setPhase({ kind: "done", result, added: false, savedTo: null, asked: open });
    // Al terminar, si la ventana está a la vista, preguntar dónde guardarla
    // (minimizada, se pregunta al volver a abrirla).
    if (open) await promptSave(result);
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    useYoutubeStore.getState().setPhase({ kind: "error", message });
  }
}

type LibraryDeps = {
  mergeLibraryAssets: (assets: LibraryAssetSummary[]) => void;
  refreshLibraryState: (options?: { preserveAssets?: LibraryAssetSummary[] }) => Promise<unknown> | unknown;
};

/**
 * Herramientas › «Descargar de YouTube, TikTok, Instagram…»: pegar un enlace de
 * cualquier red y bajar el audio a la mejor calidad que dé, como WAV de 24 bits
 * listo para la biblioteca o para separarlo en pistas (o el video en MP4).
 */
export function YoutubeModal({ library }: { library: LibraryDeps }) {
  const open = useYoutubeStore((state) => state.open);
  if (!open) return null;
  return <YoutubeDialog library={library} />;
}

function YoutubeDialog({ library }: { library: LibraryDeps }) {
  const { t } = useTranslation();
  const {
    url,
    wav,
    video,
    height,
    browser,
    toolsReady,
    videoReady,
    phase,
    close,
    setUrl,
    setWav,
    setVideo,
    setHeight,
    setBrowser,
    setPhase,
  } = useYoutubeStore();

  useEffect(() => {
    if (isMobileApp || useYoutubeStore.getState().toolsReady !== null) return;
    void youtubeToolsStatus()
      .then((status) => useYoutubeStore.setState({ toolsReady: status.ready, videoReady: Boolean(status.ffmpeg) }))
      .catch(() => useYoutubeStore.setState({ toolsReady: false, videoReady: false }));
  }, []);

  // Terminó con la ventana minimizada: al volver a abrirla, preguntar dónde
  // guardarla (una sola vez; después queda el botón «Guardar en…»).
  useEffect(() => {
    const current = useYoutubeStore.getState().phase;
    if (current.kind !== "done" || current.asked) return;
    useYoutubeStore.getState().setPhase({ ...current, asked: true });
    void promptSave(current.result);
  }, []);

  const valid = looksLikeMediaUrl(url);
  const working = phase.kind === "working";

  /** El video a la biblioteca de videos de LibreTracks (para ponerlo en la línea de tiempo). */
  const addVideo = async (result: YoutubeDownloadResult) => {
    try {
      await importVideoFiles([result.path]);
      const current = useYoutubeStore.getState().phase;
      if (current.kind === "done") setPhase({ ...current, added: true });
    } catch (cause) {
      setPhase({ kind: "error", message: String(cause) });
    }
  };
  const isVideo = (result: YoutubeDownloadResult) => /\.(mp4|mkv|webm|mov)$/i.test(result.fileName);

  const addToLibrary = async (result: YoutubeDownloadResult) => {
    try {
      const { assets } = await importAudioFilesFromPaths([{ fileName: result.fileName, sourcePath: result.path }]);
      library.mergeLibraryAssets(assets);
      await library.refreshLibraryState({ preserveAssets: assets });
      const current = useYoutubeStore.getState().phase;
      if (current.kind === "done") setPhase({ ...current, added: true });
    } catch (cause) {
      setPhase({ kind: "error", message: String(cause) });
    }
  };

  const save = async (result: YoutubeDownloadResult) => {
    try {
      const savedTo = await askWhereToSave(result);
      const current = useYoutubeStore.getState().phase;
      if (savedTo && current.kind === "done") setPhase({ ...current, savedTo });
    } catch (cause) {
      setPhase({ kind: "error", message: String(cause) });
    }
  };

  const separate = async (result: YoutubeDownloadResult) => {
    try {
      const bytes = await youtubeReadFile(result.path);
      setPhase({ kind: "idle" });
      close();
      // A la ventana del separador, con la canción ya elegida: ahí se prueba
      // la conexión (Colab o Kaggle) y se eligen las opciones.
      openSeparatorWith({ file: new Blob([bytes]), fileName: result.fileName, title: result.title });
    } catch (cause) {
      setPhase({ kind: "error", message: String(cause) });
    }
  };

  const progress = phase.kind === "working" ? phase.progress : null;
  const percent = progress && progress.percent >= 0 ? Math.round(progress.percent) : null;
  const status = !progress
    ? t(toolsReady || isMobileApp ? "youtube.starting" : "youtube.preparingTools")
    : progress.stage === "tools"
      ? isMobileApp
        ? t("youtube.wakingSeparator", { detail: progress.detail })
        : t("youtube.downloadingTools", { name: progress.detail })
      : progress.stage === "receive"
        ? t("youtube.receiving")
      : progress.stage === "verify"
        ? t("youtube.verifying")
      : progress.stage === "convert"
        ? t("youtube.converting")
        : progress.detail
          ? t("youtube.downloadingTitle", { title: progress.detail })
          : t(video ? "youtube.downloadingVideo" : "youtube.downloading");

  return (
    <div className="lt-modal-backdrop" onClick={working ? undefined : close}>
      <section
        className="lt-settings-modal lt-export-modal lt-render-modal lt-youtube-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="lt-youtube-title"
        onClick={(event) => event.stopPropagation()}
      >
        <header className="lt-settings-modal-header lt-minimizable-header">
          <div>
            <span className="lt-settings-modal-eyebrow">{t("youtube.eyebrow")}</span>
            <h2 id="lt-youtube-title">{t("youtube.title")}</h2>
            <p>{t("youtube.intro")}</p>
          </div>
          <button
            type="button"
            className="lt-minimize-button"
            title={t("youtube.minimize")}
            aria-label={t("youtube.minimize")}
            onClick={close}
          >
            <span className="material-symbols-outlined" aria-hidden="true">
              minimize
            </span>
          </button>
        </header>

        <div className="lt-settings-modal-body lt-render-modal-body">
          <label className="lt-settings-field">
            <span className="lt-settings-field-label">{t("youtube.link")}</span>
            <input
              type="url"
              value={url}
              spellCheck={false}
              placeholder="https://… (YouTube, TikTok, Instagram…)"
              disabled={working}
              onChange={(event) => setUrl(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") void startYoutubeDownload();
              }}
            />
          </label>
          {url && !valid ? <p className="lt-render-warning">{t("youtube.invalidLink")}</p> : null}

          <fieldset className="lt-render-section">
            <legend className="lt-settings-field-label">{t("youtube.what")}</legend>
            <label className="lt-youtube-option">
              <input type="radio" checked={!video} disabled={working} onChange={() => setVideo(false)} />
              <span>
                <strong>{t("youtube.audioOnly")}</strong>
                <small>{t("youtube.audioOnlyHint")}</small>
              </span>
            </label>
            <label className="lt-youtube-option">
              <input type="radio" checked={video} disabled={working} onChange={() => setVideo(true)} />
              <span>
                <strong>{t("youtube.videoMp4")}</strong>
                <small>{t("youtube.videoMp4Hint")}</small>
              </span>
            </label>
          </fieldset>

          {video ? (
            <label className="lt-settings-field">
              <span className="lt-settings-field-label">{t("youtube.videoQuality")}</span>
              <select value={height} disabled={working} onChange={(event) => setHeight(Number(event.target.value))}>
                {YOUTUBE_VIDEO_HEIGHTS.map((h) => (
                  <option key={h} value={h}>
                    {t("youtube.videoHeight", { height: h === 2160 ? "4K" : `${h}p` })}
                  </option>
                ))}
              </select>
            </label>
          ) : null}

          <fieldset className="lt-render-section" hidden={video}>
            <legend className="lt-settings-field-label">{t("youtube.quality")}</legend>
            <label className="lt-youtube-option">
              <input type="radio" checked={wav} disabled={working} onChange={() => setWav(true)} />
              <span>
                <strong>{t("youtube.wav")}</strong>
                <small>{t("youtube.wavHint")}</small>
              </span>
            </label>
            <label className="lt-youtube-option">
              <input type="radio" checked={!wav} disabled={working} onChange={() => setWav(false)} />
              <span>
                <strong>{t("youtube.original")}</strong>
                <small>{t("youtube.originalHint")}</small>
              </span>
            </label>
          </fieldset>

          {!isMobileApp ? (
            <label className="lt-settings-field">
              <span className="lt-settings-field-label">{t("youtube.browser")}</span>
              <select value={browser} disabled={working} onChange={(event) => setBrowser(event.target.value)}>
                {COOKIE_BROWSERS.map((name) => (
                  <option key={name || "none"} value={name}>
                    {t(`youtube.browsers.${name || "none"}`)}
                  </option>
                ))}
              </select>
              <small className="lt-render-hint">{t("youtube.browserHint")}</small>
            </label>
          ) : null}

          {isMobileApp && phase.kind === "idle" ? <p className="lt-render-hint">{t("youtube.mobileHint")}</p> : null}
          {!isMobileApp && toolsReady === false && phase.kind === "idle" ? (
            <p className="lt-render-hint">{t("youtube.firstTime")}</p>
          ) : null}
          {!isMobileApp && video && videoReady === false && phase.kind === "idle" ? (
            <p className="lt-render-hint">{t("youtube.firstTimeVideo")}</p>
          ) : null}

          {working ? (
            <div aria-live="polite">
              <p className="lt-render-status">{status}</p>
              <div className="lt-render-progress" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent ?? 0}>
                <div
                  className={`lt-render-progress-fill ${percent === null ? "is-indeterminate" : ""}`}
                  style={{ width: `${percent === null ? 35 : Math.max(3, percent)}%` }}
                />
              </div>
              <p className="lt-render-hint">
                {percent !== null ? `${percent}% · ` : ""}
                {t("youtube.minimizeHint")}
              </p>
            </div>
          ) : null}

          {phase.kind === "done" ? (
            <div aria-live="polite">
              <p className="lt-render-status">{t("youtube.done", { title: phase.result.title })}</p>
              <p className="lt-render-hint">
                {isVideo(phase.result)
                  ? t("youtube.doneVideo")
                  : phase.result.converted
                    ? t("youtube.doneWav")
                    : t("youtube.doneOriginal")}
              </p>
              {phase.savedTo ? <p className="lt-render-hint">{t("youtube.savedTo", { path: phase.savedTo })}</p> : null}
              {phase.added ? (
                <p className="lt-render-hint">{t(isVideo(phase.result) ? "youtube.addedVideo" : "youtube.added")}</p>
              ) : null}
            </div>
          ) : null}

          {phase.kind === "error" ? (
            <p className="lt-render-warning">
              {phase.message === "needKey"
                ? t("transport.separator.needKey")
                : phase.message === "noYoutube"
                  ? t("youtube.noYoutube")
                  : phase.message === "onlyYoutube"
                    ? t("youtube.onlyYoutube")
                  : phase.message === "verification cancelled"
                    ? t("youtube.verifyCancelled")
                  : phase.message.startsWith("login required")
                    ? t(isMobileApp ? "youtube.loginRequiredMobile" : "youtube.loginRequired")
                    : /HTTP Error 403|Forbidden/i.test(phase.message)
                      ? t("youtube.blocked", { error: phase.message })
                    : t("youtube.error", { error: phase.message })}
            </p>
          ) : null}
          {phase.kind === "error" && canVerifyInWindow(phase.message) ? (
            <p className="lt-render-hint">{t("youtube.verifyHint")}</p>
          ) : null}

          <p className="lt-render-hint lt-youtube-legal">{t("youtube.legal")}</p>
        </div>

        <div className="lt-inline-actions lt-export-modal-actions">
          {phase.kind === "done" ? (
            <>
              <button type="button" className="lt-secondary-button" onClick={() => setPhase({ kind: "idle" })}>
                {t("youtube.another")}
              </button>
              {!isMobileApp ? (
                <button type="button" className="lt-secondary-button" onClick={() => void save(phase.result)}>
                  {t("youtube.saveTo")}
                </button>
              ) : null}
              {!phase.added ? (
                <button
                  type="button"
                  className="lt-secondary-button"
                  onClick={() => void (isVideo(phase.result) ? addVideo(phase.result) : addToLibrary(phase.result))}
                >
                  {t(isVideo(phase.result) ? "youtube.addToVideos" : "youtube.addToLibrary")}
                </button>
              ) : null}
              <button type="button" className="is-primary" onClick={() => void separate(phase.result)}>
                {t("youtube.separate")}
              </button>
            </>
          ) : (
            <>
              <button type="button" className="lt-secondary-button" onClick={close}>
                {t(working ? "youtube.minimize" : "youtube.close")}
              </button>
              {!isMobileApp &&
              valid &&
              !working &&
              (looksLikeTiktokUrl(url) || (phase.kind === "error" && canVerifyInWindow(phase.message))) ? (
                <button
                  type="button"
                  className="lt-secondary-button"
                  title={t("youtube.verifyTitle")}
                  onClick={() => void startYoutubeDownload({ inWindow: true })}
                >
                  {t("youtube.verifyButton")}
                </button>
              ) : null}
              <button
                type="button"
                className="is-primary"
                disabled={!valid || working}
                onClick={() => void startYoutubeDownload()}
              >
                {t("youtube.download")}
              </button>
            </>
          )}
        </div>
      </section>
    </div>
  );
}
