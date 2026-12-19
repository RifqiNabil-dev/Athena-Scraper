import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import {
  openSocialLoginSession,
  type SocialLoginPlatform,
} from '../scrapers/playwrightSocial.js';

function printUsage(): void {
  console.log('Penggunaan CLI Login Social (Athena Scraper):');
  console.log('  npm run login:social -- --platform=threads');
  console.log('  npm run login:social -- --platform=x');
  console.log('  npm run login:social -- --platform=reddit');
  console.log('');
  console.log('Opsi:');
  console.log('  --platform=threads|x|reddit   Platform target (wajib pada mode non-interaktif)');
  console.log('  -p threads|x|reddit           Alias singkat untuk --platform');
  console.log('  --help, -h                    Tampilkan bantuan ini');
}

function normalizePlatform(raw?: string): SocialLoginPlatform | null {
  if (!raw) return null;
  const cleaned = raw.trim().toLowerCase();
  if (cleaned === 'threads' || cleaned === 'x' || cleaned === 'reddit') {
    return cleaned;
  }
  return null;
}

function parseCliArgs(argv: string[]): {
  help: boolean;
  platform: SocialLoginPlatform | null;
  invalidPlatformValue: string | null;
  autoCloseMs?: number;
} {
  let help = false;
  let rawPlatform: string | undefined;
  let autoCloseMs: number | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      help = true;
      continue;
    }

    if (arg.startsWith('--platform=')) {
      rawPlatform = arg.slice('--platform='.length);
      continue;
    }

    if (arg === '--platform' || arg === '-p') {
      rawPlatform = argv[i + 1];
      i += 1;
      continue;
    }

    if (arg.startsWith('--auto-close-ms=')) {
      const parsed = Number(arg.slice('--auto-close-ms='.length));
      if (Number.isFinite(parsed) && parsed > 0) {
        autoCloseMs = Math.trunc(parsed);
      }
      continue;
    }

    if (!arg.startsWith('-') && !rawPlatform) {
      rawPlatform = arg;
    }
  }

  // Fallback to npm_config_platform ONLY when explicitly set to 'threads' or 'x'
  if (!rawPlatform && process.env.npm_config_platform) {
    const envPlatform = normalizePlatform(process.env.npm_config_platform);
    if (envPlatform) {
      rawPlatform = envPlatform;
    }
  }

  const normalized = normalizePlatform(rawPlatform);
  return {
    help,
    platform: normalized,
    invalidPlatformValue: rawPlatform && !normalized ? rawPlatform : null,
    autoCloseMs,
  };
}

async function promptPlatformInteractively(): Promise<SocialLoginPlatform | null> {
  const rl = readline.createInterface({ input, output });
  try {
    const answer = await rl.question('Pilih platform login (1 = threads, 2 = x, 3 = reddit): ');
    const trimmed = answer.trim().toLowerCase();
    if (trimmed === '1' || trimmed === 'threads') return 'threads';
    if (trimmed === '2' || trimmed === 'x') return 'x';
    if (trimmed === '3' || trimmed === 'reddit') return 'reddit';
    return null;
  } finally {
    rl.close();
  }
}

async function main(): Promise<void> {
  const parsed = parseCliArgs(process.argv.slice(2));

  if (parsed.help) {
    printUsage();
    return;
  }

  if (parsed.invalidPlatformValue) {
    console.error(
      `[login:social] Platform tidak valid: "${parsed.invalidPlatformValue}". Gunakan "threads", "x", atau "reddit".`
    );
    printUsage();
    process.exit(1);
  }

  let platform = parsed.platform;
  if (!platform) {
    if (process.stdin.isTTY && process.stdout.isTTY) {
      platform = await promptPlatformInteractively();
    }
  }

  if (!platform) {
    console.error('[login:social] Argumen platform wajib diisi (threads, x, atau reddit).');
    printUsage();
    process.exit(1);
  }

  await openSocialLoginSession({
    platform,
    autoCloseMs: parsed.autoCloseMs,
  });
}

main().catch((err) => {
  console.error('[login:social] Gagal menjalankan sesi login medsos:', err);
  process.exit(1);
});
