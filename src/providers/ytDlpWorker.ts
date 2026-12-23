import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import { env } from "../config/env.js";
import { logger } from "../config/logger.js";

// Starting Python and loading yt-dlp takes longer than looking up a song, so one process stays open.
// It reads one JSON request per line and answers in any order.
const WORKER = `
import json, os, shutil, sys, tempfile, threading
from concurrent.futures import ThreadPoolExecutor
out = sys.stdout
sys.stdout = sys.stderr
import yt_dlp
lock = threading.Lock()
OPTIONS = {"quiet": True, "no_warnings": True, "noplaylist": True, "noprogress": True, "socket_timeout": 10,
           "cachedir": False,
           # YouTube's checks need JavaScript; Node is already on the server.
           "js_runtimes": {"node": {}}}
# Cookies from a signed-in YouTube account get past "Sign in to confirm you're not a bot".
COOKIES = os.environ.get("VIRA_YTDLP_COOKIES") or ""
if COOKIES and not os.path.isfile(COOKIES):
    sys.stderr.write("VIRA_YTDLP_COOKIES file not found: " + COOKIES + chr(10))
    COOKIES = ""
AUDIO_FORMATS = {
    "auto": "bestaudio[ext=m4a]/bestaudio/best",
    "high": "bestaudio[ext=m4a]/bestaudio[abr>=160]/bestaudio/best",
    "lossless": "bestaudio[ext=flac]/bestaudio[ext=alac]/bestaudio[ext=wav]/bestaudio[acodec*=flac]/bestaudio[ext=m4a]/bestaudio/best",
}
# Separate picture and sound, because YouTube has no combined files above 360p. H.264 plays on every Windows PC.
VIDEO = "bestvideo[vcodec^=avc1][height<=1080]+bestaudio[ext=m4a]"

def send(message):
    with lock:
        out.write(json.dumps(message) + chr(10))
        out.flush()

def resolve(request):
    try:
        # Always a new YoutubeDL: YouTube answers 403 to links from one that was used before.
        audio = AUDIO_FORMATS.get(request.get("quality") or "auto", AUDIO_FORMATS["auto"])
        options = {**OPTIONS, "format": VIDEO if request.get("video") else audio}
        jar = None
        if COOKIES:
            # yt-dlp writes cookies back when it's done, so each lookup gets its own copy.
            fd, jar = tempfile.mkstemp(suffix=".txt")
            os.close(fd)
            shutil.copyfile(COOKIES, jar)
            options["cookiefile"] = jar
        try:
            with yt_dlp.YoutubeDL(options) as ydl:
                info = ydl.extract_info(request["url"], download=False)
        finally:
            if jar:
                os.remove(jar)
        parts = info.get("requested_formats") or [info]
        send({"id": request["id"], "urls": [part["url"] for part in parts]})
    except Exception as error:
        send({"id": request["id"], "error": str(error)[:300]})

with ThreadPoolExecutor(4) as pool:
    for line in sys.stdin:
        pool.submit(resolve, json.loads(line))
`;

const TIMEOUT_MS = 20_000;
// "python3" on Linux servers, "python" on Windows. VIRA_PYTHON can point to another one.
const PYTHONS = [
    env.ytDlp.python,
    ...(process.platform === "win32" ? ["python"] : ["python3", "python"]),
].filter((p): p is string => !!p);
let pythonAt = 0;
let lastError: string | null = null;

/** For the health check: whether songs can be turned into playable links, and if not, why. */
export const ytDlpStatus = () => ({ running: !!worker, lastError });

const BLOCK_MS = 15 * 60_000;
let blockedUntil = 0;

/**
 * True for a while after YouTube asked this server to prove it isn't a bot. It asks for every song then,
 * and finding out takes seconds each time, which the app could spend playing the video itself.
 */
export const youtubeBlocked = () => Date.now() < blockedUntil;

/** Notes whether YouTube is refusing this server, from how a lookup went. Other errors are about one video. */
export function noteYouTubeAnswer(error: string | null) {
    if (!error) blockedUntil = 0;
    else if (/not a bot/i.test(error)) blockedUntil = Date.now() + BLOCK_MS;
}

let worker: ChildProcess | null = null;
let nextId = 1;
const waiting = new Map<number, (urls: string[] | null) => void>();

function stop(child: ChildProcess, reason: string) {
    if (worker !== child) return;
    worker = null; // the next request starts a new one
    pythonAt = (pythonAt + 1) % PYTHONS.length;
    lastError = reason;
    logger.warn({ reason }, "yt-dlp worker stopped");
    for (const done of [...waiting.values()]) done(null);
}

function start(): ChildProcess {
    const child = spawn(PYTHONS[pythonAt], ["-u", "-c", WORKER], {
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
    });
    let complaint = "";
    child.stderr!.on(
        "data",
        (data) => (complaint = (complaint + data).slice(-300)),
    );
    worker = child;
    child.on("error", (err) => stop(child, err.message));
    child.on("exit", (code) =>
        stop(
            child,
            `exit ${code} ${complaint.trim().split("\n").pop() ?? ""}`.trim(),
        ),
    );
    child.stdin!.on("error", () => {});
    createInterface({ input: child.stdout! }).on("line", (line) => {
        try {
            const message = JSON.parse(line) as {
                id: number;
                urls?: string[];
                error?: string;
            };
            lastError = message.error ?? null;
            noteYouTubeAnswer(lastError);
            if (message.error)
                logger.warn(
                    { err: message.error },
                    "yt-dlp could not resolve a song",
                );
            waiting.get(message.id)?.(
                message.urls?.length &&
                    message.urls.every((u) => /^https?:\/\//i.test(u))
                    ? message.urls
                    : null,
            );
        } catch {
            // not one of our messages
        }
    });
    return child;
}

/** Have Python loaded before the first song is requested. Tries each Python once. */
export function warmYtDlp(triesLeft = PYTHONS.length) {
    if (worker || triesLeft <= 0) return;
    start().once("close", () => warmYtDlp(triesLeft - 1));
}

/** Stops the Python worker on shutdown; any lookups still waiting fail instead of hanging. */
export function stopYtDlp() {
    const child = worker;
    worker = null;
    for (const done of [...waiting.values()]) done(null);
    waiting.clear();
    if (child) {
        try {
            child.kill();
        } catch {}
    }
}

function ask(request: {
    url: string;
    video?: boolean;
    quality?: "auto" | "high" | "lossless";
}): Promise<string[] | null> {
    const child = worker ?? start();
    const id = nextId++;
    return new Promise((resolve) => {
        const done = (result: string[] | null) => {
            clearTimeout(timer);
            waiting.delete(id);
            resolve(result);
        };
        const timer = setTimeout(() => done(null), TIMEOUT_MS);
        waiting.set(id, done);
        child.stdin!.write(`${JSON.stringify({ id, ...request })}\n`);
    });
}

/**
 * About one link in five answers 403 when asked for the whole file, though small pieces still work.
 * So make the same request the player will make, and drop it once the answer is in.
 */
async function linkWorks(url: string): Promise<boolean> {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), 5000);
    try {
        const res = await fetch(url, {
            headers: { Range: "bytes=0-" },
            signal: abort.signal,
        });
        return res.ok;
    } catch {
        return false;
    } finally {
        clearTimeout(timer);
        abort.abort();
    }
}

const ATTEMPTS = 4;

/** Links that were checked to play all the way through. */
async function askForWorking(request: {
    url: string;
    video?: boolean;
    quality?: "auto" | "high" | "lossless";
}): Promise<string[] | null> {
    if (youtubeBlocked()) return null;
    for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
        const urls = await ask(request);
        if (!urls) return null;
        // Only the sound (always last) is requested whole; a video's picture is fetched in pieces, which aren't refused.
        if (await linkWorks(urls[urls.length - 1])) return urls;
        logger.info(
            { attempt },
            "YouTube refused its own link; asking for another",
        );
    }
    return null;
}

export async function resolveWithWorker(
    url: string,
    quality: "auto" | "high" | "lossless" = "auto",
): Promise<string | null> {
    return (await askForWorking({ url, quality }))?.[0] ?? null;
}

/** Picture and sound of a video, as two links to play in sync. */
export async function resolveVideoWithWorker(
    url: string,
): Promise<{ videoUrl: string; audioUrl: string } | null> {
    const urls = await askForWorking({ url, video: true });
    return urls?.length === 2 ? { videoUrl: urls[0], audioUrl: urls[1] } : null;
}
