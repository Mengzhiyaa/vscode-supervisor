const fs = require('node:fs');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');
const JSZip = require('jszip');

// Both the packaging script and the extension install from release archives.
// Only write the requested executable, always to the caller's staging path.
exports.extractZipBinary = async function extractZipBinary(archivePath, binaryName, stagedPath) {
    const zip = await JSZip.loadAsync(await fs.promises.readFile(archivePath));
    const entry = Object.values(zip.files).find(
        (file) => !file.dir && path.posix.basename(file.name) === binaryName,
    );
    if (!entry) {
        throw new Error(`Could not find ${binaryName} in ${path.basename(archivePath)}`);
    }
    await pipeline(entry.nodeStream(), fs.createWriteStream(stagedPath));
};
