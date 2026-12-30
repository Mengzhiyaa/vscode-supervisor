export function extractZipBinary(
    archivePath: string,
    binaryName: string,
    stagedPath: string,
): Promise<void>;

/** Basename of the archive's license file (e.g. `LICENSE`), or null if none. */
export function extractZipLicense(archivePath: string, stagedPath: string): Promise<string | null>;

export function isLicenseFileName(name: string): boolean;
