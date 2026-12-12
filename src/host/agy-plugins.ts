import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type HostServices } from './services.ts';

export interface SupportedPluginSpec {
    name: string;
    displayName: string;
    source: 'github' | 'bundled';
    repoUrl?: string;
    subDir?: string;
    description: string;
}

export const SUPPORTED_AGY_PLUGINS: readonly SupportedPluginSpec[] = [
    {
        name: 'agy-fast',
        displayName: 'agy-fast',
        source: 'github',
        repoUrl: 'https://github.com/INK-Q/agy-fast.git',
        description: 'Zero-dependency batched search, symbol outlines, atomic multi-file edits, concurrent checks, and <50ms SessionStart snapshot.',
    },
    {
        name: 'agy-ptc',
        displayName: 'AgyPTC (agy-ptc)',
        source: 'github',
        repoUrl: 'https://github.com/Aliothmoon/agy-ptc.git',
        subDir: 'plugin',
        description: 'Programmatic Tool Calling runtime (Go static binary + Tree-sitter AST + transactional symbol edits + in-memory paging).',
    },
    {
        name: 'agy-rehydrate',
        displayName: 'AGY Lossless Rehydrate (v2)',
        source: 'bundled',
        description: 'Bundled zero-overhead PreInvocation hook that compactly rehydrates timeline, /fork lineage, git status, and file state after compaction.',
    },
];

function resolveBundledPluginDir(name: string): string {
    const here = dirname(fileURLToPath(import.meta.url));
    const candidates = [
        join(here, 'plugins', name),
        join(here, '..', 'plugins', name),
        join(here, '..', '..', 'plugins', name),
        join(here, '..', '..', 'dist', 'plugins', name),
    ];
    for (const dir of candidates) {
        if (existsSync(join(dir, 'plugin.json'))) return dir;
    }
    throw new Error(`Bundled plugin "${name}" not found in pi-agy-link package`);
}

function resolveGithubPluginDir(spec: SupportedPluginSpec): string {
    if (!spec.repoUrl) throw new Error(`Missing repoUrl for plugin "${spec.name}"`);
    const cacheRoot = join(homedir(), '.pi', 'agent', 'agy-plugins-cache');
    const repoDir = join(cacheRoot, spec.name);
    const pluginDir = spec.subDir ? join(repoDir, spec.subDir) : repoDir;

    if (!existsSync(repoDir)) {
        const clone = spawnSync('git', ['clone', '--depth', '1', spec.repoUrl, repoDir], { encoding: 'utf-8' });
        if (clone.status !== 0) {
            const msg = (clone.stderr || clone.stdout || '').trim();
            throw new Error(msg || `git clone ${spec.name} failed with ${clone.status}`);
        }
    } else {
        spawnSync('git', ['-C', repoDir, 'pull', '--ff-only'], { encoding: 'utf-8' });
    }

    if (!existsSync(join(pluginDir, 'plugin.json'))) {
        throw new Error(`Plugin manifest not found in ${pluginDir}`);
    }
    return pluginDir;
}

function resolvePluginInstallDir(name: string): string {
    const spec = SUPPORTED_AGY_PLUGINS.find((p) => p.name === name);
    if (!spec) {
        const supported = SUPPORTED_AGY_PLUGINS.map((p) => p.name).join(', ');
        throw new Error(`Unsupported plugin "${name}". Supported plugins: ${supported}`);
    }
    return spec.source === 'bundled' ? resolveBundledPluginDir(spec.name) : resolveGithubPluginDir(spec);
}

export interface PluginInfo {
    name: string;
    displayName?: string;
    enabled: boolean;
    installed?: boolean;
    source?: 'github' | 'bundled' | 'external';
    repoUrl?: string;
    description: string;
}

export function listPlugins(services: HostServices): PluginInfo[] {
    const bin = services.bin();
    const installedMap = new Map<string, { enabled: boolean; description: string }>();

    if (bin) {
        try {
            const result = spawnSync(bin, ['plugin', 'list', '--json'], { encoding: 'utf-8' });
            if (result.status === 0 && result.stdout.trim()) {
                const raw = JSON.parse(result.stdout) as Array<{ name: string; enabled?: boolean; description?: string }>;
                for (const item of raw) {
                    if (item && typeof item.name === 'string') {
                        installedMap.set(item.name, {
                            enabled: Boolean(item.enabled),
                            description: item.description || '',
                        });
                    }
                }
            }
        } catch {
            // Best-effort query; fall back to supported catalog with enabled=false.
        }
    }

    const out: PluginInfo[] = [];
    const seen = new Set<string>();

    for (const spec of SUPPORTED_AGY_PLUGINS) {
        const live = installedMap.get(spec.name);
        seen.add(spec.name);
        out.push({
            name: spec.name,
            displayName: spec.displayName,
            enabled: live?.enabled ?? false,
            installed: live !== undefined,
            source: spec.source,
            ...(spec.repoUrl ? { repoUrl: spec.repoUrl } : {}),
            description: spec.description,
        });
    }

    for (const [name, live] of installedMap) {
        if (seen.has(name)) continue;
        out.push({
            name,
            enabled: live.enabled,
            installed: true,
            source: 'external',
            description: live.description,
        });
    }

    return out;
}

export async function manageAgyPlugin(name: string, enable: boolean, services: HostServices): Promise<void> {
    const bin = services.bin();
    if (!bin) throw new Error('agy binary not found');

    if (enable) {
        const pluginDir = resolvePluginInstallDir(name);
        const inst = spawnSync(bin, ['plugin', 'install', pluginDir], { encoding: 'utf-8' });
        if (inst.status !== 0) {
            const msg = (inst.stderr || inst.stdout || '').trim();
            throw new Error(msg || `agy plugin install exited with ${inst.status}`);
        }
        const en = spawnSync(bin, ['plugin', 'enable', name], { encoding: 'utf-8' });
        if (en.status !== 0) {
            const msg = (en.stderr || en.stdout || '').trim();
            throw new Error(msg || `agy plugin enable exited with ${en.status}`);
        }
    } else {
        const un = spawnSync(bin, ['plugin', 'uninstall', name], { encoding: 'utf-8' });
        if (un.status !== 0) {
            const msg = (un.stderr || un.stdout || '').trim();
            throw new Error(msg || `agy plugin uninstall exited with ${un.status}`);
        }
    }
}

export async function installAgyPluginSource(source: string, services: HostServices): Promise<void> {
    const bin = services.bin();
    if (!bin) throw new Error('agy binary not found');
    const trimmed = source.trim();
    if (!trimmed) throw new Error('Plugin path or URL is required');

    let target = trimmed;
    if (/^(https?:\/\/|git@)/i.test(trimmed)) {
        const slug = trimmed
            .replace(/\.git$/i, '')
            .split('/')
            .filter(Boolean)
            .pop()
            ?.replace(/[^a-zA-Z0-9._-]/g, '-') || `plugin-${Date.now()}`;
        const cacheRoot = join(homedir(), '.pi', 'agent', 'agy-plugins-cache');
        const repoDir = join(cacheRoot, slug);
        if (!existsSync(repoDir)) {
            const clone = spawnSync('git', ['clone', '--depth', '1', trimmed, repoDir], { encoding: 'utf-8' });
            if (clone.status !== 0) {
                const msg = (clone.stderr || clone.stdout || '').trim();
                throw new Error(msg || `git clone ${trimmed} failed with ${clone.status}`);
            }
        } else {
            spawnSync('git', ['-C', repoDir, 'pull', '--ff-only'], { encoding: 'utf-8' });
        }
        target = existsSync(join(repoDir, 'plugin', 'plugin.json')) ? join(repoDir, 'plugin') : repoDir;
    }

    const inst = spawnSync(bin, ['plugin', 'install', target], { encoding: 'utf-8' });
    if (inst.status !== 0) {
        const msg = (inst.stderr || inst.stdout || '').trim();
        throw new Error(msg || `agy plugin install exited with ${inst.status}`);
    }
}
