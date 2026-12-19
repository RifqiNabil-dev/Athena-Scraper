import { openGeminiLoginSession } from '../ai/geminiWebAutomator.js';

async function main(): Promise<void> {
  await openGeminiLoginSession();
}

main().catch((err) => {
  console.error('[login:gemini] Gagal menjalankan sesi login Gemini Web:', err);
  process.exit(1);
});
