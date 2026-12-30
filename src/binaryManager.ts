/**
 * Binary Manager — Runtime auto-download for universal VSIX installs.
 *
 * On extension activation, checks whether core and language-provided binaries
 * are available. If missing, downloads them from GitHub Releases with a VS
 * Code progress notification.
 */

import { getErrorMessage } from './shared/errors';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as https from 'https';
import * as http from 'http';
import { execFile, execFileSync } from 'child_process';
import { createHash } from 'crypto';
import { pipeline } from 'stream/promises';
import { promisify } from 'util';
import {
    extractZipBinary,
    extractZipLicense,
    isLicenseFileName,
} from '../scripts/extract-zip-binary.cjs';
import * as vscode from 'vscode';
import { type BinaryDefinition, type IBinaryProvider } from './api';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const BINARY_VERSION_STATE_KEY = 'supervisor.binaryManager.installedVersions';
const DOWNLOAD_TIMEOUT_MS = 60_000;
const MAX_REDIRECTS = 3;
/** Hosts a release download may be redirected to (GitHub release assets). */
const ALLOWED_DOWNLOAD_HOSTS = new Set(['github.com', 'objects.githubusercontent.com']);
const execFileAsync = promisify(execFile);

const isWindows = os.platform() === 'win32';

class DownloadTimeoutError extends Error {
    constructor(
        public readonly url: string,
        public readonly timeoutMs: number,
    ) {
        super(`Download timed out after ${Math.floor(timeoutMs / 1000)}s for ${url}`);
        this.name = 'DownloadTimeoutError';
    }
}

interface BinaryDownloadInfo {
    platform: string;
    archiveFile: string;
    downloadUrl: string;
    installDir: string;
    destPath: string;
}

interface ResolvedBinaryDefinition {
    definition: BinaryDefinition;
    version?: string;
    /** `sha256:<hex>` expected archive digest keyed by platform, when declared. */
    checksums?: Record<string, string>;
}

function resolveInstallDir(extensionPath: string, installDir: string): string {
    return path.isAbsolute(installDir) ? installDir : path.join(extensionPath, installDir);
}

function getBundledBinaryVersions(extensionPath: string): Record<string, string> {
    const pkgPath = path.join(extensionPath, 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'));
    const deps = pkg?.positron?.binaryDependencies;
    if (!deps) {
        throw new Error('Could not find positron.binaryDependencies in package.json');
    }
    return deps as Record<string, string>;
}

function getBundledBinaryChecksums(extensionPath: string): Record<string, Record<string, string>> {
    const pkgPath = path.join(extensionPath, 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'));
    return (pkg?.positron?.binaryChecksums ?? {}) as Record<string, Record<string, string>>;
}

/** Expected `sha256:<hex>` digest for an archive, or undefined when the
 *  manifest declares none (language-provided binaries). */
export function getExpectedChecksum(
    checksums: Readonly<Record<string, string>> | undefined,
    platform: string,
): string | undefined {
    return checksums?.[platform];
}

export async function verifyChecksum(filePath: string, expectedDigest: string): Promise<void> {
    const separator = expectedDigest.indexOf(':');
    const algorithm = separator >= 0 ? expectedDigest.slice(0, separator) : '';
    const expected = separator >= 0 ? expectedDigest.slice(separator + 1) : '';
    if (algorithm !== 'sha256' || !expected) {
        throw new Error(`Unsupported checksum '${expectedDigest}' for ${path.basename(filePath)}`);
    }
    const hash = createHash(algorithm);
    // Streamed hashing keeps memory bounded regardless of archive size.
    await pipeline(fs.createReadStream(filePath), hash as never);
    const actual = hash.digest('hex');
    if (actual !== expected.toLowerCase()) {
        throw new Error(
            `Checksum mismatch for ${path.basename(filePath)}: expected ${expected}, got ${actual}`,
        );
    }
}

function getBinaryDefs(
    extensionPath: string,
    binaryProviders: ReadonlyArray<IBinaryProvider>,
): Record<string, ResolvedBinaryDefinition> {
    const bundledVersions = getBundledBinaryVersions(extensionPath);
    const bundledChecksums = getBundledBinaryChecksums(extensionPath);
    const defs: Record<string, ResolvedBinaryDefinition> = {
        kallichore: {
            definition: {
                repo: 'posit-dev/kallichore-builds',
                binaryName: isWindows ? 'kcserver.exe' : 'kcserver',
                archivePattern: (version, platform) => `kallichore-${version}-${platform}.zip`,
                installDir: 'resources/kallichore',
            },
            version: bundledVersions.kallichore,
            checksums: bundledChecksums.kallichore,
        },
    };

    for (const provider of binaryProviders) {
        for (const [name, definition] of Object.entries(provider.getBinaryDefinitions())) {
            defs[name] = {
                definition,
                version: definition.version ?? bundledVersions[name],
                checksums: bundledChecksums[name],
            };
        }
    }

    return defs;
}

// ---------------------------------------------------------------------------
// Platform detection
// ---------------------------------------------------------------------------

function detectPlatform(): string {
    const platformMap: Record<string, string> = {
        darwin: 'darwin',
        linux: 'linux',
        win32: 'windows',
    };
    const archMap: Record<string, string> = {
        x64: 'x64',
        arm64: 'arm64',
    };

    const p = platformMap[os.platform()];
    const a = archMap[os.arch()];

    if (!p || !a) {
        throw new Error(`Unsupported platform: ${os.platform()}-${os.arch()}`);
    }

    return `${p}-${a}`;
}

function getDownloadInfo(
    def: BinaryDefinition,
    version: string,
    basePlatform: string,
    extensionPath: string,
): BinaryDownloadInfo {
    const platform = def.platformOverride ? def.platformOverride(basePlatform) : basePlatform;
    const archiveFile = def.archivePattern(version, platform);
    const downloadUrl = `https://github.com/${def.repo}/releases/download/${version}/${archiveFile}`;
    const installDir = resolveInstallDir(extensionPath, def.installDir);
    const destPath = path.join(installDir, def.binaryName);

    return { platform, archiveFile, downloadUrl, installDir, destPath };
}

// ---------------------------------------------------------------------------
// Download with redirect following
// ---------------------------------------------------------------------------

function download(
    url: string,
    destPath: string,
    timeoutMs: number,
    onProgress?: (bytes: number) => void,
): Promise<void> {
    return new Promise((resolve, reject) => {
        let file: fs.WriteStream | undefined;
        let settled = false;
        let currentUrl = url;
        let activeRequest: http.ClientRequest | undefined;

        const finish = () => {
            if (settled) {
                return;
            }
            settled = true;
            clearTimeout(timeoutHandle);
            resolve();
        };

        const fail = (err: Error) => {
            if (settled) {
                return;
            }
            settled = true;
            clearTimeout(timeoutHandle);
            activeRequest?.destroy();
            file?.destroy();
            fs.unlink(destPath, () => {
                reject(err);
            });
        };

        const timeoutHandle = setTimeout(() => {
            fail(new DownloadTimeoutError(currentUrl, timeoutMs));
        }, timeoutMs);

        const request = (nextUrl: string, redirectCount: number) => {
            if (settled) {
                return;
            }
            if (redirectCount > MAX_REDIRECTS) {
                fail(new Error('Too many redirects'));
                return;
            }

            currentUrl = nextUrl;
            let parsed: URL;
            try {
                parsed = new URL(nextUrl);
            } catch {
                fail(new Error(`Invalid download URL: ${nextUrl}`));
                return;
            }
            if (parsed.protocol !== 'https:') {
                fail(new Error(`Refusing non-HTTPS download URL: ${nextUrl}`));
                return;
            }
            if (!ALLOWED_DOWNLOAD_HOSTS.has(parsed.hostname.toLowerCase())) {
                fail(new Error(`Refusing download from unexpected host: ${parsed.hostname}`));
                return;
            }
            const requestRef = https.get(nextUrl, (response) => {
                if (
                    response.statusCode &&
                    response.statusCode >= 300 &&
                    response.statusCode < 400 &&
                    response.headers.location
                ) {
                    response.resume();
                    // Resolve relative Location headers against the current URL.
                    let redirected: string;
                    try {
                        redirected = new URL(response.headers.location, currentUrl).toString();
                    } catch {
                        fail(new Error(`Invalid redirect Location: ${response.headers.location}`));
                        return;
                    }
                    request(redirected, redirectCount + 1);
                    return;
                }

                if (response.statusCode && response.statusCode !== 200) {
                    response.resume();
                    fail(
                        new Error(`Download failed: HTTP ${response.statusCode} for ${currentUrl}`),
                    );
                    return;
                }

                let downloaded = 0;
                response.on('data', (chunk: Buffer) => {
                    downloaded += chunk.length;
                    onProgress?.(downloaded);
                });

                file = fs.createWriteStream(destPath);
                pipeline(response, file).then(finish, fail);
            });

            activeRequest = requestRef;
            requestRef.on('error', (err) => {
                fail(err instanceof Error ? err : new Error(getErrorMessage(err)));
            });
        };

        request(url, 0);
    });
}

// ---------------------------------------------------------------------------
// Find binary in extracted directory
// ---------------------------------------------------------------------------

function findBinary(dir: string, binaryName: string): string | null {
    const entries = fs.readdirSync(dir, { withFileTypes: true });

    for (const entry of entries) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isFile() && entry.name === binaryName) {
            return fullPath;
        }
        if (entry.isDirectory()) {
            const found = findBinary(fullPath, binaryName);
            if (found) {
                return found;
            }
        }
    }

    return null;
}

/** License file shipped next to the binary in a tar.gz archive, if any. */
export function findLicenseFile(dir: string): string | null {
    let entries: fs.Dirent[];
    try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
        return null;
    }
    for (const entry of entries) {
        if (entry.isFile() && isLicenseFileName(entry.name)) {
            return path.join(dir, entry.name);
        }
    }
    for (const entry of entries) {
        if (entry.isDirectory()) {
            const found = findLicenseFile(path.join(dir, entry.name));
            if (found) {
                return found;
            }
        }
    }
    return null;
}

/**
 * Copies the staged license next to the installed binary, preserving the
 * file name it had in the release archive (e.g. `LICENSE`). Returns the
 * installed file name, or undefined when no license was staged.
 */
export function retainLicenseFile(
    stagedLicensePath: string | undefined,
    licenseFileName: string | undefined,
    installDir: string,
): string | undefined {
    if (!stagedLicensePath || !licenseFileName || !fs.existsSync(stagedLicensePath)) {
        return undefined;
    }
    const dest = path.join(installDir, licenseFileName);
    // Basenames from archives must never escape the install dir (zip-slip guard).
    if (!path.resolve(dest).startsWith(`${path.resolve(installDir)}${path.sep}`)) {
        throw new Error(`Refusing to install license outside install dir: ${licenseFileName}`);
    }
    fs.copyFileSync(stagedLicensePath, dest);
    return licenseFileName;
}

export function parseBinaryVersionOutput(output: string): string | undefined {
    const trimmed = output.trim();
    if (!trimmed) {
        return undefined;
    }
    // Handles outputs like "Ark 0.1.227" or "kcserver 0.1.63".
    return trimmed.match(/\b(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/)?.[1];
}

async function resolveInstalledVersion(binaryPath: string): Promise<string | undefined> {
    try {
        const { stdout } = await execFileAsync(binaryPath, ['--version'], {
            encoding: 'utf8',
            timeout: 5000,
            windowsHide: true,
        });
        return parseBinaryVersionOutput(stdout);
    } catch {
        return undefined;
    }
}

export function getExpectedBinaryVersion(def: BinaryDefinition, releaseVersion: string): string {
    return def.reportedVersion ?? releaseVersion;
}

export function isBinaryVersionCompatible(
    def: BinaryDefinition,
    installedVersion: string | undefined,
    releaseVersion: string,
): boolean {
    return installedVersion === getExpectedBinaryVersion(def, releaseVersion);
}

// ---------------------------------------------------------------------------
// Install a single binary
// ---------------------------------------------------------------------------

async function installBinary(
    name: string,
    def: BinaryDefinition,
    version: string,
    basePlatform: string,
    extensionPath: string,
    log: vscode.LogOutputChannel,
    progress: vscode.Progress<{ message?: string; increment?: number }>,
    checksums?: Record<string, string>,
): Promise<void> {
    const downloadInfo = getDownloadInfo(def, version, basePlatform, extensionPath);
    const { platform, archiveFile, downloadUrl, installDir, destPath } = downloadInfo;
    const expectedBinaryVersion = getExpectedBinaryVersion(def, version);

    log.info(`[BinaryManager] Downloading ${name} ${version} (${platform})...`);
    progress.report({ message: `Downloading ${name} ${version}...` });

    fs.mkdirSync(installDir, { recursive: true });

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `${name}-install-`));

    try {
        const archivePath = path.join(tmpDir, archiveFile);

        // Download
        await download(downloadUrl, archivePath, DOWNLOAD_TIMEOUT_MS, (bytes) => {
            progress.report({
                message: `Downloading ${name}... ${(bytes / 1024 / 1024).toFixed(1)} MB`,
            });
        });

        const expectedChecksum = getExpectedChecksum(checksums, platform);
        if (expectedChecksum) {
            await verifyChecksum(archivePath, expectedChecksum);
            log.info(`[BinaryManager] Verified checksum for ${archiveFile}`);
        } else {
            log.warn(
                `[BinaryManager] No checksum declared for ${name} (${platform}); skipping archive verification`,
            );
        }

        progress.report({ message: `Extracting ${name}...` });

        // Stage and verify the new executable before replacing the active one.
        // The staged filename keeps the .exe suffix on Windows.
        const stagedPath = path.join(
            installDir,
            `.install-${process.pid}-${Date.now()}-${def.binaryName}`,
        );
        const stagedLicensePath = path.join(
            tmpDir,
            `.install-${process.pid}-${Date.now()}-LICENSE`,
        );
        let licenseFileName: string | undefined;
        try {
            if (def.archiveType === 'tar.gz') {
                const extractDir = path.join(tmpDir, 'extracted');
                fs.mkdirSync(extractDir);
                execFileSync('tar', ['-xzf', archivePath, '-C', extractDir], { stdio: 'pipe' });
                const binaryPath = findBinary(extractDir, def.binaryName);
                if (!binaryPath) {
                    throw new Error(`Could not find ${def.binaryName} in ${archiveFile}`);
                }
                fs.copyFileSync(binaryPath, stagedPath);
                const licensePath = findLicenseFile(extractDir);
                if (licensePath) {
                    fs.copyFileSync(licensePath, stagedLicensePath);
                    licenseFileName = path.basename(licensePath);
                }
            } else {
                await extractZipBinary(archivePath, def.binaryName, stagedPath);
                licenseFileName =
                    (await extractZipLicense(archivePath, stagedLicensePath)) ?? undefined;
            }
            if (!isWindows) {
                fs.chmodSync(stagedPath, 0o755);
            }

            const installedVersion = await resolveInstalledVersion(stagedPath);
            if (!isBinaryVersionCompatible(def, installedVersion, version)) {
                throw new Error(
                    `Downloaded ${name} reported version ${installedVersion ?? 'unknown'}; ` +
                        `expected ${expectedBinaryVersion} (release ${version})`,
                );
            }

            // rename is atomic on Unix. Windows cannot replace an existing file with
            // renameSync, so remove it only after the staged executable is verified.
            if (isWindows && fs.existsSync(destPath)) {
                fs.unlinkSync(destPath);
            }
            fs.renameSync(stagedPath, destPath);

            // Retain the release archive's license next to the binary, but
            // only once the binary itself is verified and installed.
            const retainedLicense = retainLicenseFile(
                stagedLicensePath,
                licenseFileName,
                installDir,
            );
            if (retainedLicense) {
                log.info(`[BinaryManager] Retained license file ${retainedLicense} for ${name}`);
            } else {
                log.warn(`[BinaryManager] No license file found in ${archiveFile} for ${name}`);
            }
        } finally {
            fs.rmSync(stagedPath, { force: true });
            fs.rmSync(stagedLicensePath, { force: true });
        }

        const size = (fs.statSync(destPath).size / 1024 / 1024).toFixed(2);
        log.info(`[BinaryManager] ✅ Installed ${name} ${version} (${size} MB) → ${destPath}`);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Ensures that core and language-provided binaries are available.
 *
 * - If binaries already exist (platform-specific VSIX), returns immediately.
 * - If any binaries are missing (universal VSIX), downloads them from GitHub
 *   Releases with a progress notification.
 *
 * This should be called early in `activate()`, before the session manager or
 * runtime discovery attempts to use the binaries.
 */
export async function ensureBinaries(
    context: vscode.ExtensionContext,
    log: vscode.LogOutputChannel,
    binaryProviders: ReadonlyArray<IBinaryProvider> = [],
): Promise<void> {
    const defs = getBinaryDefs(context.extensionPath, binaryProviders);
    const platform = detectPlatform();

    // Check which binaries are missing or incompatible with package.json.
    const needsInstall: string[] = [];
    const installedVersions = context.globalState.get<Record<string, string>>(
        BINARY_VERSION_STATE_KEY,
        {},
    );
    let installedVersionsChanged = false;

    for (const [name, resolvedDef] of Object.entries(defs)) {
        const { definition: def, version: expectedVersion } = resolvedDef;
        const expectedBinaryVersion = expectedVersion
            ? getExpectedBinaryVersion(def, expectedVersion)
            : undefined;
        const binaryPath = path.join(
            resolveInstallDir(context.extensionPath, def.installDir),
            def.binaryName,
        );

        if (!fs.existsSync(binaryPath)) {
            needsInstall.push(name);
            log.info(`[BinaryManager] ${name} binary not found at ${binaryPath}`);
            continue;
        }

        const detectedVersion = await resolveInstalledVersion(binaryPath);
        let installedVersion = detectedVersion ?? installedVersions[name];

        if (detectedVersion && installedVersions[name] !== detectedVersion) {
            installedVersions[name] = detectedVersion;
            installedVersionsChanged = true;
        }

        if (!installedVersion && expectedBinaryVersion) {
            // Some environments may block spawning binaries during activation.
            // If the file exists but version probing fails, assume bundled version
            // to avoid a perpetual download loop.
            installedVersion = expectedBinaryVersion;
            installedVersions[name] = expectedBinaryVersion;
            installedVersionsChanged = true;
            log.debug(
                `[BinaryManager] ${name} version probe failed; assuming expected=${expectedBinaryVersion}`,
            );
        }

        if (expectedVersion && !isBinaryVersionCompatible(def, installedVersion, expectedVersion)) {
            needsInstall.push(name);
            log.warn(
                `[BinaryManager] ${name} version mismatch: ` +
                    `installed=${installedVersion ?? 'unknown'}, ` +
                    `expected=${expectedBinaryVersion} (release ${expectedVersion}); upgrading`,
            );
        }
    }

    if (needsInstall.length === 0) {
        if (installedVersionsChanged) {
            await context.globalState.update(BINARY_VERSION_STATE_KEY, installedVersions);
        }
        log.debug('[BinaryManager] All binaries present, skipping download');
        return;
    }

    log.info(
        `[BinaryManager] Binaries requiring installation: ${needsInstall.join(', ')}. Starting download...`,
    );

    // Download with progress notification
    await vscode.window.withProgress(
        {
            location: vscode.ProgressLocation.Notification,
            title: 'Ark: Installing binaries',
            cancellable: false,
        },
        async (progress) => {
            for (const name of needsInstall) {
                const resolvedDef = defs[name];
                const { definition: def, version } = resolvedDef;

                if (!version) {
                    log.warn(`[BinaryManager] No version found for ${name}, skipping`);
                    continue;
                }

                const downloadInfo = getDownloadInfo(def, version, platform, context.extensionPath);

                try {
                    await installBinary(
                        name,
                        def,
                        version,
                        platform,
                        context.extensionPath,
                        log,
                        progress,
                        resolvedDef.checksums,
                    );

                    // Update version cache
                    installedVersions[name] = getExpectedBinaryVersion(def, version);
                    installedVersionsChanged = true;
                } catch (err) {
                    const message = getErrorMessage(err);
                    log.error(`[BinaryManager] Failed to install ${name}: ${message}`);

                    if (err instanceof DownloadTimeoutError) {
                        const timeoutSeconds = Math.floor(DOWNLOAD_TIMEOUT_MS / 1000);
                        const manualHint = [
                            `[BinaryManager] ${name} download timed out after ${timeoutSeconds}s.`,
                            `[BinaryManager] Manual download URL: ${downloadInfo.downloadUrl}`,
                            `[BinaryManager] Save extracted binary to: ${downloadInfo.destPath}`,
                            `[BinaryManager] Ensure directory exists: ${downloadInfo.installDir}`,
                        ].join('\n');

                        log.error(manualHint);

                        void vscode.window.showErrorMessage(
                            `${name} download timed out after ${timeoutSeconds}s. ` +
                                `Download from ${downloadInfo.downloadUrl}, extract ${def.binaryName}, and place it at ${downloadInfo.destPath}.`,
                        );
                        continue;
                    }

                    void vscode.window.showErrorMessage(
                        `Failed to download ${name} binary: ${message}. ` +
                            `You can set the binary path manually in settings or run 'npm run install:binaries'.`,
                    );
                }
            }

            // Persist installed versions
            if (installedVersionsChanged) {
                await context.globalState.update(BINARY_VERSION_STATE_KEY, installedVersions);
            }

            progress.report({ message: 'Done!' });
        },
    );
}
