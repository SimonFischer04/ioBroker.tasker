import assert from 'node:assert/strict';
import { execFileSync, spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import project from '../tasker/project.json';
import { loadRelease } from './lib/protocol';

describe('Tasker release signing', function () {
    this.timeout(15_000);

    let root: string;
    let privateKey: string;
    let keyPath: string;
    let bundle: string;
    let xml: string;

    before(() => {
        root = mkdtempSync(join(tmpdir(), 'tasker-phone-build-'));
        const repository = join(__dirname, '..');
        mkdirSync(join(root, 'scripts'));
        mkdirSync(join(root, 'admin'));
        cpSync(join(repository, 'scripts', 'build-phone.mjs'), join(root, 'scripts', 'build-phone.mjs'));
        cpSync(join(repository, 'tasker'), join(root, 'tasker'), {
            recursive: true,
            filter: path => !/[/\\](handler-release\.json|release-public\.pem)$/.test(path),
        });
        privateKey = testPrivateKey();
        keyPath = join(root, 'test-private.pem');
        writeFileSync(keyPath, privateKey, { mode: 0o600 });
        bundle = join(root, 'tasker', 'handler-release.json');
        xml = join(root, 'admin', 'Tasker.prj.xml');
        execFileSync(process.execPath, ['scripts/build-phone.mjs', keyPath], { cwd: root });
    });

    after(() => {
        if (root) {
            rmSync(root, { recursive: true, force: true });
        }
    });

    function testPrivateKey(): string {
        const { privateKey: key } = generateKeyPairSync('rsa', { modulusLength: 2048 });
        return key.export({ type: 'pkcs8', format: 'pem' }).toString();
    }

    function signRelease(key: string, tag?: string): SpawnSyncReturns<string> {
        return spawnSync(process.execPath, ['scripts/build-phone.mjs', '--release'], {
            cwd: root,
            encoding: 'utf8',
            env: {
                ...process.env,
                TASKER_RELEASE_PRIVATE_KEY: key,
                GITHUB_REF_TYPE: tag ? 'tag' : '',
                GITHUB_REF_NAME: tag ?? '',
            },
        });
    }

    it('requires the matching secret and project XML and regenerates the signed bundle', () => {
        const missing = signRelease('');
        assert.equal(missing.status, 1);
        assert.match(missing.stderr, /Set the TASKER_RELEASE_PRIVATE_KEY Actions secret/);

        const wrong = signRelease(testPrivateKey());
        assert.equal(wrong.status, 1);
        assert.match(wrong.stderr, /Use the same key/);

        const expectedXml = readFileSync(xml, 'utf8');
        const checkedInBundle = readFileSync(bundle, 'utf8');
        try {
            writeFileSync(xml, `${expectedXml}\n`);
            const staleXml = signRelease(privateKey);
            assert.equal(staleXml.status, 1);
            assert.match(staleXml.stderr, /commit the current Tasker project XML/);
            assert.equal(readFileSync(bundle, 'utf8'), checkedInBundle);
        } finally {
            writeFileSync(xml, expectedXml);
        }

        const signed = signRelease(privateKey);
        assert.equal(signed.status, 0, signed.stderr);
        assert.equal(readFileSync(bundle, 'utf8'), checkedInBundle);
        assert.equal(loadRelease(join(root, 'tasker')).version, project.handlerVersion);
        assert.equal(loadRelease(join(root, 'tasker'), 'legacy').version, project.legacyHandlerVersion);
    });

    it('rejects a revision older than a preceding release tag', () => {
        const git = (...args: string[]): Buffer =>
            execFileSync('git', ['-c', 'user.name=Tasker test', '-c', 'user.email=test@example.com', ...args], {
                cwd: root,
            });
        const metadata = join(root, 'tasker', 'project.json');
        git('init', '--quiet');
        writeFileSync(metadata, JSON.stringify({ ...project, handlerVersion: project.handlerVersion + 1 }));
        try {
            git('add', 'tasker', 'admin/Tasker.prj.xml');
            git('-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'Previous release');
            git('tag', 'v1.0.0');
        } finally {
            writeFileSync(metadata, JSON.stringify(project));
        }

        const current = signRelease(privateKey, 'v1.0.0');
        assert.equal(current.status, 0, current.stderr);
        const downgrade = signRelease(privateKey, 'v1.0.1');
        assert.equal(downgrade.status, 1);
        assert.match(
            downgrade.stderr,
            /Increase the handler version before signing a change to the handler from v1\.0\.0/,
        );
    });

    it('rejects a legacy-only revision increase below the preceding current revision', () => {
        const metadata = join(root, 'tasker', 'project.json');
        const originalMetadata = readFileSync(metadata, 'utf8');
        const originalBundle = readFileSync(bundle, 'utf8');
        try {
            rmSync(bundle);
            writeFileSync(
                metadata,
                JSON.stringify({ ...project, legacyHandlerVersion: project.legacyHandlerVersion - 1 }),
            );
            execFileSync(process.execPath, ['scripts/build-phone.mjs', keyPath], { cwd: root });
            const previousBundle = readFileSync(bundle, 'utf8');
            writeFileSync(metadata, originalMetadata);

            const signed = signRelease(privateKey);
            assert.equal(signed.status, 1);
            assert.match(signed.stderr, /Increase the handler version.*the checked-in package/);
            assert.equal(readFileSync(bundle, 'utf8'), previousBundle);
        } finally {
            writeFileSync(metadata, originalMetadata);
            writeFileSync(bundle, originalBundle);
        }
    });

    it('rejects a stale or out-of-range legacy revision before replacing either signed variant', () => {
        const metadata = join(root, 'tasker', 'project.json');
        const checkedInBundle = readFileSync(bundle, 'utf8');
        try {
            for (const legacyHandlerVersion of [0, -1, 1.5, project.handlerVersion]) {
                writeFileSync(metadata, JSON.stringify({ ...project, legacyHandlerVersion }));
                const invalid = signRelease(privateKey);
                assert.equal(invalid.status, 1);
                assert.match(invalid.stderr, /Invalid Tasker project revision metadata/);
                assert.equal(readFileSync(bundle, 'utf8'), checkedInBundle);
            }
            for (const legacyHandlerVersion of [project.legacyHandlerVersion, project.handlerVersion]) {
                writeFileSync(
                    metadata,
                    JSON.stringify({ ...project, handlerVersion: project.handlerVersion + 2, legacyHandlerVersion }),
                );
                const stale = signRelease(privateKey);
                assert.equal(stale.status, 1);
                assert.match(stale.stderr, /Increase the handler version before signing/);
                assert.equal(readFileSync(bundle, 'utf8'), checkedInBundle);
            }
        } finally {
            writeFileSync(metadata, JSON.stringify(project));
        }
    });
});
