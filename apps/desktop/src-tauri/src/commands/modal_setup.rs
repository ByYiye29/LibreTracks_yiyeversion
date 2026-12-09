//! «Instalar mi separador en Modal»: lo que hacía `modal/instalar.sh` desde la
//! Terminal, con un botón y sin escribir comandos (Mac y Windows).
//!
//! 1. Herramientas: uv (de su página oficial en GitHub) en la carpeta de datos de
//!    la app; uv trae solo su Python 3.11 y la herramienta de Modal.
//! 2. El separador: la última versión de su repositorio (GitHub, público).
//! 3. Sesión de Modal: si este equipo no la tiene, `modal setup` abre el
//!    navegador para crear la cuenta o iniciar sesión y pulsar «Authorize».
//! 4. Claves: las mismas que `modal/claves.sh` (`~/.separador_modal_claves`,
//!    «Nombre:clave» por línea); si no hay, se crea la de «Yo».
//! 5. Modelos (≈7 GB, una vez y sin gastar GPU) y publicar: da el enlace.
//!
//! Lo publica en la cuenta de Modal de quien lo usa: tú, para actualizar el tuyo;
//! un amigo, para tener el suyo y gastar sus propios créditos.

use std::{
    fs,
    io::{BufRead, BufReader, Write},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
};

use futures_util::StreamExt;
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};

const PROGRESS_EVENT: &str = "modal-setup:progress";
const SOURCE_ZIP: &str =
    "https://codeload.github.com/ByYiye29/separador_secuencias_xyiye/zip/refs/heads/main";
/// Versión de los modelos si el separador descargado no la dice (`MODELOS_VERSION` de
/// `modal/instalar.sh`, que se lee de ahí: un modelo nuevo no pide otra versión de la app).
const DEFAULT_MODELS_VERSION: u32 = 3;

/// `MODELOS_VERSION=3` de `modal/instalar.sh` -> "v3".
pub(crate) fn models_version(instalar_sh: &str) -> String {
    let number = instalar_sh
        .lines()
        .find_map(|line| line.trim().strip_prefix("MODELOS_VERSION="))
        .and_then(|value| value.trim().parse::<u32>().ok())
        .unwrap_or(DEFAULT_MODELS_VERSION);
    format!("v{number}")
}
const KEYS_FILE: &str = ".separador_modal_claves";
const MODELS_MARKER: &str = ".separador_modal_modelos";

static RUNNING: AtomicBool = AtomicBool::new(false);
static CANCEL: AtomicBool = AtomicBool::new(false);
static CHILD: Mutex<Option<Child>> = Mutex::new(None);

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModalSetupProgress {
    /// tools, source, login, keys, models, deploy, done
    pub stage: &'static str,
    /// 0..100 o -1 (sin saber).
    pub percent: f64,
    /// Una línea de lo que va diciendo Modal (para el registro de la ventana).
    pub line: Option<String>,
    /// La dirección para iniciar sesión, si el navegador no se abrió solo.
    pub login_url: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModalSetupResult {
    pub url: String,
    pub key: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModalKey {
    pub name: String,
    pub key: String,
}

fn emit(app: &AppHandle, stage: &'static str, percent: f64, line: Option<String>) {
    let _ = app.emit(
        PROGRESS_EVENT,
        ModalSetupProgress { stage, percent, line, login_url: None },
    );
}

struct Running;
impl Running {
    fn acquire() -> Option<Self> {
        RUNNING
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .ok()?;
        CANCEL.store(false, Ordering::Release);
        Some(Self)
    }
}
impl Drop for Running {
    fn drop(&mut self) {
        RUNNING.store(false, Ordering::Release);
    }
}

fn home() -> Result<PathBuf, String> {
    dirs_home().ok_or_else(|| "no se encontró la carpeta de usuario".to_string())
}

fn dirs_home() -> Option<PathBuf> {
    std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).map(PathBuf::from)
}

fn work_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("no data directory available: {e}"))?
        .join("separador-modal");
    fs::create_dir_all(&dir).map_err(|e| format!("no se pudo crear {}: {e}", dir.display()))?;
    Ok(dir)
}

fn uv_path(dir: &Path) -> PathBuf {
    dir.join(if cfg!(windows) { "uv.exe" } else { "uv" })
}

/// El archivo de uv para este equipo (github.com/astral-sh/uv, releases).
pub(crate) fn uv_asset(os: &str, arch: &str) -> Option<&'static str> {
    match (os, arch) {
        ("macos", "aarch64") => Some("uv-aarch64-apple-darwin.tar.gz"),
        ("macos", _) => Some("uv-x86_64-apple-darwin.tar.gz"),
        ("windows", "aarch64") => Some("uv-aarch64-pc-windows-msvc.zip"),
        ("windows", _) => Some("uv-x86_64-pc-windows-msvc.zip"),
        ("linux", "aarch64") => Some("uv-aarch64-unknown-linux-gnu.tar.gz"),
        ("linux", _) => Some("uv-x86_64-unknown-linux-gnu.tar.gz"),
        _ => None,
    }
}

async fn download(app: &AppHandle, url: &str, dest: &Path, stage: &'static str) -> Result<(), String> {
    let client = reqwest::Client::builder()
        .user_agent(format!("LibreTracks/{}", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|e| e.to_string())?;
    let response = client.get(url).send().await.map_err(|e| format!("no se pudo descargar: {e}"))?;
    if !response.status().is_success() {
        return Err(format!("no se pudo descargar ({})", response.status()));
    }
    let total = response.content_length().unwrap_or(0);
    let part = dest.with_extension("part");
    let mut file = fs::File::create(&part).map_err(|e| e.to_string())?;
    let mut stream = response.bytes_stream();
    let mut done: u64 = 0;
    while let Some(chunk) = stream.next().await {
        if CANCEL.load(Ordering::Acquire) {
            let _ = fs::remove_file(&part);
            return Err("cancelado".into());
        }
        let chunk = chunk.map_err(|e| format!("descarga interrumpida: {e}"))?;
        file.write_all(&chunk).map_err(|e| e.to_string())?;
        done += chunk.len() as u64;
        emit(app, stage, if total > 0 { done as f64 * 100.0 / total as f64 } else { -1.0 }, None);
    }
    drop(file);
    fs::rename(&part, dest).map_err(|e| e.to_string())
}

async fn ensure_uv(app: &AppHandle, dir: &Path) -> Result<PathBuf, String> {
    let uv = uv_path(dir);
    if uv.is_file() {
        return Ok(uv);
    }
    let asset = uv_asset(std::env::consts::OS, std::env::consts::ARCH)
        .ok_or_else(|| "este sistema no es compatible".to_string())?;
    let archive = dir.join(asset);
    download(
        app,
        &format!("https://github.com/astral-sh/uv/releases/latest/download/{asset}"),
        &archive,
        "tools",
    )
    .await?;
    let wanted = if cfg!(windows) { "uv.exe" } else { "uv" };
    if asset.ends_with(".zip") {
        let file = fs::File::open(&archive).map_err(|e| e.to_string())?;
        let mut zip = zip::ZipArchive::new(file).map_err(|e| format!("archivo de uv dañado: {e}"))?;
        let index = (0..zip.len())
            .find(|&i| zip.by_index(i).map(|f| f.name().rsplit('/').next() == Some(wanted)).unwrap_or(false))
            .ok_or_else(|| "el archivo de uv no trae uv".to_string())?;
        let mut entry = zip.by_index(index).map_err(|e| e.to_string())?;
        let mut out = fs::File::create(&uv).map_err(|e| e.to_string())?;
        std::io::copy(&mut entry, &mut out).map_err(|e| e.to_string())?;
    } else {
        // .tar.gz: el `tar` del sistema (siempre está en Mac y Linux).
        let unpack = dir.join("uv-unpack");
        let _ = fs::remove_dir_all(&unpack);
        fs::create_dir_all(&unpack).map_err(|e| e.to_string())?;
        let status = Command::new("tar")
            .arg("-xzf")
            .arg(&archive)
            .arg("-C")
            .arg(&unpack)
            .status()
            .map_err(|e| format!("no se pudo abrir el archivo de uv: {e}"))?;
        if !status.success() {
            return Err("no se pudo abrir el archivo de uv".into());
        }
        let found = find_file(&unpack, wanted).ok_or_else(|| "el archivo de uv no trae uv".to_string())?;
        fs::copy(&found, &uv).map_err(|e| e.to_string())?;
        let _ = fs::remove_dir_all(&unpack);
    }
    let _ = fs::remove_file(&archive);
    make_executable(&uv)?;
    Ok(uv)
}

fn find_file(dir: &Path, name: &str) -> Option<PathBuf> {
    for entry in fs::read_dir(dir).ok()?.flatten() {
        let path = entry.path();
        if path.is_dir() {
            if let Some(found) = find_file(&path, name) {
                return Some(found);
            }
        } else if path.file_name().and_then(|n| n.to_str()) == Some(name) {
            return Some(path);
        }
    }
    None
}

#[cfg(unix)]
fn make_executable(path: &Path) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;
    let mut permissions = fs::metadata(path).map_err(|e| e.to_string())?.permissions();
    permissions.set_mode(0o755);
    fs::set_permissions(path, permissions).map_err(|e| e.to_string())
}

#[cfg(not(unix))]
fn make_executable(_path: &Path) -> Result<(), String> {
    Ok(())
}

/// La última versión del separador, en `<datos>/separador-modal/repo`.
async fn fetch_source(app: &AppHandle, dir: &Path) -> Result<PathBuf, String> {
    let archive = dir.join("separador.zip");
    download(app, SOURCE_ZIP, &archive, "source").await?;
    let repo = dir.join("repo");
    let _ = fs::remove_dir_all(&repo);
    fs::create_dir_all(&repo).map_err(|e| e.to_string())?;
    let file = fs::File::open(&archive).map_err(|e| e.to_string())?;
    let mut zip = zip::ZipArchive::new(file).map_err(|e| format!("archivo del separador dañado: {e}"))?;
    for i in 0..zip.len() {
        let mut entry = zip.by_index(i).map_err(|e| e.to_string())?;
        let Some(inner) = entry.enclosed_name() else { continue };
        // Sin la carpeta de arriba («separador_secuencias_xyiye-main/»).
        let relative: PathBuf = inner.components().skip(1).collect();
        if relative.as_os_str().is_empty() {
            continue;
        }
        let target = repo.join(relative);
        if entry.is_dir() {
            fs::create_dir_all(&target).map_err(|e| e.to_string())?;
        } else {
            if let Some(parent) = target.parent() {
                fs::create_dir_all(parent).map_err(|e| e.to_string())?;
            }
            let mut out = fs::File::create(&target).map_err(|e| e.to_string())?;
            std::io::copy(&mut entry, &mut out).map_err(|e| e.to_string())?;
        }
    }
    let _ = fs::remove_file(&archive);
    if !repo.join("modal_app.py").is_file() {
        return Err("el separador descargado no trae modal_app.py".into());
    }
    Ok(repo)
}

/// `uv tool run --python 3.11 --with cbor2<6 modal <args>` (como `modal/_cli.sh`).
fn modal_command(uv: &Path, repo: &Path, args: &[&str]) -> Command {
    let mut command = Command::new(uv);
    command
        .args(["tool", "run", "--python", "3.11", "--with", "cbor2<6", "modal"])
        .args(args)
        .current_dir(repo)
        .env("PYTHONUNBUFFERED", "1")
        .env("PYTHONIOENCODING", "utf-8")
        // Sin colores ni barras animadas: se leen línea a línea.
        .env("NO_COLOR", "1")
        .env("TERM", "dumb")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000); // sin ventana de consola
    }
    command
}

/// Ejecuta Modal mostrando lo que dice; devuelve su salida completa.
fn run_modal(app: &AppHandle, uv: &Path, repo: &Path, args: &[&str], stage: &'static str) -> Result<String, String> {
    let mut child = modal_command(uv, repo, args)
        .spawn()
        .map_err(|e| format!("no se pudo ejecutar la herramienta de Modal: {e}"))?;
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    *CHILD.lock().unwrap() = Some(child);
    let (tx, rx) = std::sync::mpsc::channel::<String>();
    let mut readers = Vec::new();
    for pipe in [stdout.map(|p| Box::new(p) as Box<dyn std::io::Read + Send>), stderr.map(|p| Box::new(p) as Box<dyn std::io::Read + Send>)]
        .into_iter()
        .flatten()
    {
        let tx = tx.clone();
        readers.push(std::thread::spawn(move || {
            // Modal separa con \r las barras de progreso: cada trozo es una línea.
            let mut reader = BufReader::new(pipe);
            let mut buf = Vec::new();
            loop {
                buf.clear();
                match reader.read_until(b'\n', &mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {
                        for part in String::from_utf8_lossy(&buf).split('\r') {
                            let line = part.trim_end().to_string();
                            if !line.trim().is_empty() {
                                let _ = tx.send(line);
                            }
                        }
                    }
                }
            }
        }));
    }
    drop(tx);
    let mut output = String::new();
    let mut login_opened = false;
    for line in rx {
        if let Some(url) = login_url(&line) {
            if !login_opened {
                login_opened = true;
                let _ = app.emit(
                    PROGRESS_EVENT,
                    ModalSetupProgress { stage, percent: -1.0, line: None, login_url: Some(url) },
                );
            }
        }
        emit(app, stage, -1.0, Some(line.clone()));
        output.push_str(&line);
        output.push('\n');
    }
    for reader in readers {
        let _ = reader.join();
    }
    let status = CHILD
        .lock()
        .unwrap()
        .take()
        .map(|mut child| child.wait())
        .transpose()
        .map_err(|e| e.to_string())?;
    if CANCEL.load(Ordering::Acquire) {
        return Err("cancelado".into());
    }
    match status {
        Some(status) if status.success() => Ok(output),
        _ => {
            let tail: Vec<&str> = output.lines().rev().take(6).collect();
            Err(tail.into_iter().rev().collect::<Vec<_>>().join("\n"))
        }
    }
}

/// La dirección para autorizar este equipo en Modal (por si el navegador no se abre).
fn login_url(line: &str) -> Option<String> {
    let start = line.find("https://modal.com/token-flow/")?;
    let url: String = line[start..].chars().take_while(|c| !c.is_whitespace()).collect();
    Some(url)
}

/// El enlace del separador publicado (`https://<cuenta>--separador-web….modal.run`).
pub(crate) fn deployed_url(output: &str) -> Option<String> {
    output
        .split(|c: char| c.is_whitespace() || c == '(' || c == ')')
        .find(|word| word.starts_with("https://") && word.ends_with(".modal.run") && word.contains("separador-web"))
        .map(str::to_owned)
}

const WORDS: [&str; 76] = [
    "alba", "arpa", "aurora", "bosque", "brisa", "cedro", "cielo", "coral", "cosecha", "cruz", "cumbre",
    "dulce", "estrella", "fe", "flauta", "fuente", "gloria", "gozo", "gracia", "himno", "isla", "jardin",
    "lago", "luz", "llama", "manantial", "mar", "mesa", "miel", "monte", "nube", "oasis", "olivo", "paz",
    "perla", "piedra", "pino", "playa", "pradera", "rio", "roca", "rosa", "sal", "salmo", "sol", "sendero",
    "tierra", "trigo", "valle", "vid", "viento", "vina", "zafiro", "arco", "ancla", "canto", "coro",
    "bendicion", "amor", "alegria", "esperanza", "luna", "fuego", "rocio", "senda", "faro", "puerta",
    "camino", "nardo", "lirio", "olivar", "cantico", "pastor", "aguila", "cordero", "trompeta",
];

/// Una clave fácil de escribir: tres palabras y dos números (como `modal/_cli.sh`).
pub(crate) fn new_key() -> String {
    // Azar del sistema (las claves de RandomState salen del generador del sistema operativo).
    use std::hash::{BuildHasher, Hasher};
    let mut hasher = std::collections::hash_map::RandomState::new().build_hasher();
    hasher.write_u128(
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or_default(),
    );
    let bytes = hasher.finish().to_le_bytes();
    let pick = |i: usize| WORDS[(u16::from_le_bytes([bytes[i], bytes[i + 1]]) as usize) % WORDS.len()];
    format!("{}-{}-{}-{:02}", pick(0), pick(2), pick(4), u16::from_le_bytes([bytes[6], bytes[7]]) % 100)
}

pub(crate) fn parse_keys(text: &str) -> Vec<ModalKey> {
    text.lines()
        .filter_map(|line| {
            let (name, key) = line.trim().split_once(':')?;
            let (name, key) = (name.trim(), key.trim());
            (!name.is_empty() && !key.is_empty()).then(|| ModalKey { name: name.into(), key: key.into() })
        })
        .collect()
}

fn keys_path() -> Result<PathBuf, String> {
    Ok(home()?.join(KEYS_FILE))
}

fn read_keys() -> Result<Vec<ModalKey>, String> {
    let path = keys_path()?;
    Ok(fs::read_to_string(&path).map(|text| parse_keys(&text)).unwrap_or_default())
}

fn write_keys(keys: &[ModalKey]) -> Result<(), String> {
    let path = keys_path()?;
    let text: String = keys.iter().map(|k| format!("{}:{}\n", k.name, k.key)).collect();
    fs::write(&path, text).map_err(|e| format!("no se pudieron guardar las claves: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&path, fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

fn upload_keys(app: &AppHandle, uv: &Path, repo: &Path, keys: &[ModalKey]) -> Result<(), String> {
    let list = keys.iter().map(|k| format!("{}:{}", k.name, k.key)).collect::<Vec<_>>().join(",");
    let secret = format!("STEM_API_TOKEN={list}");
    run_modal(app, uv, repo, &["secret", "create", "--force", "separador", &secret], "keys").map(|_| ())
}

fn my_key(keys: &[ModalKey]) -> Option<String> {
    keys.iter().find(|k| k.name == "Yo").or_else(|| keys.first()).map(|k| k.key.clone())
}

fn guard<T>(result: Result<T, String>) -> Result<T, String> {
    if CANCEL.load(Ordering::Acquire) {
        Err("cancelado".into())
    } else {
        result
    }
}

/// Instala o actualiza el separador en la cuenta de Modal de este equipo.
#[tauri::command]
pub async fn modal_setup_run(app: AppHandle) -> Result<ModalSetupResult, String> {
    let _running = Running::acquire().ok_or_else(|| "ya se está instalando".to_string())?;
    let dir = work_dir(&app)?;

    emit(&app, "tools", -1.0, None);
    let uv = guard(ensure_uv(&app, &dir).await)?;
    emit(&app, "source", -1.0, None);
    let repo = guard(fetch_source(&app, &dir).await)?;

    let worker = app.clone();
    tauri::async_runtime::spawn_blocking(move || -> Result<ModalSetupResult, String> {
        let app = worker;
        // La herramienta de Modal (la primera vez uv baja Python y Modal).
        emit(&app, "tools", -1.0, None);
        run_modal(&app, &uv, &repo, &["--version"], "tools")?;

        // Sesión: si este equipo no la tiene, se abre el navegador.
        emit(&app, "login", -1.0, None);
        if run_modal(&app, &uv, &repo, &["token", "info"], "login").is_err() {
            guard(Ok(()))?;
            run_modal(&app, &uv, &repo, &["setup"], "login")?;
        }

        emit(&app, "keys", -1.0, None);
        let mut keys = read_keys()?;
        if keys.is_empty() {
            keys.push(ModalKey { name: "Yo".into(), key: new_key() });
            write_keys(&keys)?;
        }
        upload_keys(&app, &uv, &repo, &keys)?;

        let marker = home()?.join(MODELS_MARKER);
        let wanted = models_version(&fs::read_to_string(repo.join("modal").join("instalar.sh")).unwrap_or_default());
        let have = fs::read_to_string(&marker).ok().and_then(|t| t.lines().next().map(str::to_owned));
        if have.as_deref() != Some(wanted.as_str()) {
            emit(&app, "models", -1.0, None);
            run_modal(&app, &uv, &repo, &["run", "modal_app.py::descargar"], "models")?;
            let _ = fs::write(&marker, format!("{wanted}\n"));
        }

        emit(&app, "deploy", -1.0, None);
        let output = run_modal(&app, &uv, &repo, &["deploy", "modal_app.py"], "deploy")?;
        let url = deployed_url(&output)
            .ok_or_else(|| "se publicó, pero no encontré el enlace (.modal.run) en lo que dijo Modal".to_string())?;
        let key = my_key(&keys).unwrap_or_default();
        emit(&app, "done", 100.0, None);
        Ok(ModalSetupResult { url, key })
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Detiene la instalación (el paso en marcha se corta).
#[tauri::command(async)]
pub fn modal_setup_cancel() {
    CANCEL.store(true, Ordering::Release);
    if let Some(child) = CHILD.lock().unwrap().as_mut() {
        let _ = child.kill();
    }
}

/// Las claves de este separador («Nombre:clave»), para dárselas a cada persona.
#[tauri::command(async)]
pub fn modal_setup_keys() -> Result<Vec<ModalKey>, String> {
    read_keys()
}

/// Crea (o quita, con `remove`) la clave de una persona y la sube a Modal.
#[tauri::command]
pub async fn modal_setup_key(app: AppHandle, name: String, remove: Option<bool>) -> Result<Vec<ModalKey>, String> {
    let name = name.trim().replace(':', "-");
    if name.is_empty() {
        return Err("escribe un nombre".into());
    }
    let dir = work_dir(&app)?;
    let uv = uv_path(&dir);
    let repo = dir.join("repo");
    if !uv.is_file() || !repo.join("modal_app.py").is_file() {
        return Err("primero instala el separador desde este equipo".into());
    }
    let _running = Running::acquire().ok_or_else(|| "hay una instalación en marcha".to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        let mut keys = read_keys()?;
        keys.retain(|k| k.name != name);
        if !remove.unwrap_or(false) {
            keys.push(ModalKey { name: name.clone(), key: new_key() });
        }
        if keys.is_empty() {
            return Err("debe quedar al menos una clave".into());
        }
        upload_keys(&app, &uv, &repo, &keys)?;
        write_keys(&keys)?;
        Ok(keys)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_the_deployed_link_and_the_login_link() {
        let output = "✓ Created objects.\n└── 🔨 Created web function web => https://ana--separador-web.us-east.modal.run (unauthenticated)\n✓ App deployed";
        assert_eq!(deployed_url(output).as_deref(), Some("https://ana--separador-web.us-east.modal.run"));
        assert_eq!(deployed_url("nothing here"), None);
        assert_eq!(
            login_url("Web authentication finished at https://modal.com/token-flow/tf-AbC123 now").as_deref(),
            Some("https://modal.com/token-flow/tf-AbC123")
        );
    }

    #[test]
    fn keys_round_trip_like_claves_sh() {
        let keys = parse_keys("Yo:cedro-gozo-luz-41\n\nAna:arpa-sol-vid-07\nmal\n");
        assert_eq!(keys.len(), 2);
        assert_eq!(my_key(&keys).as_deref(), Some("cedro-gozo-luz-41"));
        let key = new_key();
        assert_eq!(key.split('-').count(), 4, "{key}");
    }

    #[test]
    fn reads_the_models_version_from_instalar_sh() {
        assert_eq!(models_version("set -e\nMODELOS_VERSION=3\necho"), "v3");
        assert_eq!(models_version(""), "v3");
    }

    #[test]
    fn has_uv_for_mac_and_windows() {
        assert_eq!(uv_asset("macos", "x86_64"), Some("uv-x86_64-apple-darwin.tar.gz"));
        assert_eq!(uv_asset("macos", "aarch64"), Some("uv-aarch64-apple-darwin.tar.gz"));
        assert_eq!(uv_asset("windows", "x86_64"), Some("uv-x86_64-pc-windows-msvc.zip"));
    }
}
