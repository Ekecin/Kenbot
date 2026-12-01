// ⏱  KenBot timing settings: change the numbers here, save the file, and restart the app.
// (All values are in milliseconds: 1000 = 1 second.)
//
// You can also override the first three without editing this file by adding lines such as
//     GEMINI_BACKUP_AFTER_MS=20000
// to your .env file.

export const TIMING = {
  /**
   * How long to wait for the main answer before ALSO asking a backup at the same time.
   * The main request is NOT cancelled: whichever one answers first is used. So a slow but working
   * answer is never thrown away, and a quick one from the backup rescues a stuck one.
   */
  backupAfterMs: {
    text: 12_000, // typed chat
    voice: 8_000, // voice conversations (people expect a faster reply)
  },

  /**
   * The longest to wait for ANY answer before showing "that's taking longer than usual".
   * Keep this under 60 seconds if you deploy on Vercel (its default limit for this route).
   */
  giveUpMs: 45_000,

  /** In the browser: how long with NOTHING arriving before the page gives up. Keep it above giveUpMs. */
  browserStallMs: 60_000,
};
