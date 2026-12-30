import * as assert from 'assert';
import type { BinaryDefinition } from '../../api';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createHash } from 'crypto';
import {
    findLicenseFile,
    getExpectedBinaryVersion,
    getExpectedChecksum,
    isBinaryVersionCompatible,
    parseBinaryVersionOutput,
    retainLicenseFile,
    verifyChecksum,
} from '../../binaryManager';

function makeDefinition(overrides: Partial<BinaryDefinition> = {}): BinaryDefinition {
    return {
        repo: 'example/example',
        binaryName: 'example',
        archivePattern: (version, platform) => `example-${version}-${platform}.zip`,
        installDir: 'resources/example',
        ...overrides,
    };
}

suite('[Unit] BinaryManager version contracts', () => {
    test('uses the release tag when the binary reports the same version', () => {
        const definition = makeDefinition();

        assert.strictEqual(getExpectedBinaryVersion(definition, '0.1.67'), '0.1.67');
        assert.strictEqual(isBinaryVersionCompatible(definition, '0.1.67', '0.1.67'), true);
    });

    test('compares against an explicit reported version instead of the release tag', () => {
        const definition = makeDefinition({
            reportedVersion: '0.1.252+14.6618e9a',
        });

        assert.strictEqual(
            getExpectedBinaryVersion(definition, 'ark-0.1.252-14-6618e9a'),
            '0.1.252+14.6618e9a',
        );
        assert.strictEqual(
            isBinaryVersionCompatible(definition, '0.1.252+14.6618e9a', 'ark-0.1.252-14-6618e9a'),
            true,
        );
        assert.strictEqual(
            isBinaryVersionCompatible(
                definition,
                'ark-0.1.252-14-6618e9a',
                'ark-0.1.252-14-6618e9a',
            ),
            false,
        );
    });
});

suite('[Unit] BinaryManager checksum and version parsing', () => {
    test('parses version output and rejects empty output', () => {
        assert.strictEqual(parseBinaryVersionOutput('kcserver 0.1.79'), '0.1.79');
        assert.strictEqual(parseBinaryVersionOutput('  '), undefined);
        assert.strictEqual(parseBinaryVersionOutput('no version here'), undefined);
    });

    test('looks up expected checksum by platform', () => {
        const checksums = { kallichore: { 'darwin-arm64': 'sha256:abc' } };
        assert.strictEqual(getExpectedChecksum(checksums.kallichore, 'darwin-arm64'), 'sha256:abc');
        assert.strictEqual(getExpectedChecksum(checksums.kallichore, 'linux-x64'), undefined);
        assert.strictEqual(getExpectedChecksum(undefined, 'linux-x64'), undefined);
    });

    test('verifyChecksum accepts matching digest and rejects mismatches', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'binary-checksum-test-'));
        const file = path.join(dir, 'archive.zip');
        const contents = Buffer.from('fake archive contents');
        fs.writeFileSync(file, contents);
        try {
            const digest = 'sha256:' + createHash('sha256').update(contents).digest('hex');
            await verifyChecksum(file, digest);
            await assert.rejects(
                verifyChecksum(file, 'sha256:' + '0'.repeat(64)),
                /Checksum mismatch/,
            );
            await assert.rejects(verifyChecksum(file, 'md5:abc'), /Unsupported checksum/);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});

suite('[Unit] BinaryManager license retention', () => {
    test('findLicenseFile finds a shipped license by basename', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'binary-license-test-'));
        try {
            fs.writeFileSync(path.join(dir, 'kcserver'), 'binary');
            assert.strictEqual(findLicenseFile(dir), null);
            fs.writeFileSync(path.join(dir, 'LICENSE'), 'license');
            assert.strictEqual(findLicenseFile(dir), path.join(dir, 'LICENSE'));
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    test('retainLicenseFile installs the license next to the binary', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'binary-license-test-'));
        const installDir = path.join(dir, 'install');
        fs.mkdirSync(installDir);
        const staged = path.join(dir, 'staged-LICENSE');
        try {
            fs.writeFileSync(staged, 'Apache-2.0');
            assert.strictEqual(retainLicenseFile(staged, 'LICENSE', installDir), 'LICENSE');
            assert.strictEqual(
                fs.readFileSync(path.join(installDir, 'LICENSE'), 'utf8'),
                'Apache-2.0',
            );
            // Suffix / case variants keep their original file name.
            assert.strictEqual(retainLicenseFile(staged, 'License.txt', installDir), 'License.txt');
            assert.ok(fs.existsSync(path.join(installDir, 'License.txt')));
            // Missing staged file or name is a no-op.
            assert.strictEqual(retainLicenseFile(undefined, 'LICENSE', installDir), undefined);
            assert.strictEqual(
                retainLicenseFile(path.join(dir, 'missing'), 'LICENSE', installDir),
                undefined,
            );
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    test('retainLicenseFile refuses a license name escaping the install dir', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'binary-license-test-'));
        const installDir = path.join(dir, 'install');
        fs.mkdirSync(installDir);
        const staged = path.join(dir, 'staged');
        try {
            fs.writeFileSync(staged, 'x');
            assert.throws(
                () => retainLicenseFile(staged, '../evil.txt', installDir),
                /outside install dir/,
            );
            assert.throws(() => retainLicenseFile(staged, '..', installDir), /outside install dir/);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});
