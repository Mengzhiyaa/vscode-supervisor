const fs = require('node:fs');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');
const JSZip = require('jszip');

// Both the packaging script and the extension install from release archives.
// Only write the requested executable, always to the caller's staging path.

// License files shipped inside a release archive (e.g. Kallichore's `LICENSE`).
// Matching is by basename, case-insensitive: LICENSE, LICENSE.txt, LICENSE.md,
// LICENCE, COPYING, ...
const LICENSE_FILE_PATTERN = /^(?:licen[cs]e|copying)(?:\..*)?$/i;

function isLicenseFileName(name) {
    return LICENSE_FILE_PATTERN.test(path.posix.basename(name));
}

async function extractZipEntry(archivePath, entry, stagedPath) {
    await pipeline(entry.nodeStream(), fs.createWriteStream(stagedPath));
}

exports.isLicenseFileName = isLicenseFileName;
exports.LICENSE_FILE_PATTERN = LICENSE_FILE_PATTERN;

exports.extractZipBinary = async function extractZipBinary(archivePath, binaryName, stagedPath) {
    const zip = await JSZip.loadAsync(await fs.promises.readFile(archivePath));
    const entry = Object.values(zip.files).find(
        (file) => !file.dir && path.posix.basename(file.name) === binaryName,
    );
    if (!entry) {
        throw new Error(`Could not find ${binaryName} in ${path.basename(archivePath)}`);
    }
    await extractZipEntry(archivePath, entry, stagedPath);
};

/**
 * Extracts the archive's license file (matched by basename) to `stagedPath`.
 * Returns the license file's basename when found, or `null` when the archive
 * ships none. The caller installs it next to the executable (preserving the
 * original file name) only after the executable itself has been verified.
 */
exports.extractZipLicense = async function extractZipLicense(archivePath, stagedPath) {
    const zip = await JSZip.loadAsync(await fs.promises.readFile(archivePath));
    const entry = Object.values(zip.files).find(
        (file) => !file.dir && isLicenseFileName(file.name),
    );
    if (!entry) {
        return null;
    }
    await extractZipEntry(archivePath, entry, stagedPath);
    return path.posix.basename(entry.name);
};
