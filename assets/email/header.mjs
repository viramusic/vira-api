// Draws header.png, the picture at the top of every email: a sound wave in dots, in Vira's colours.
// Run from the link folder, which has the drawing library: node ../api/assets/email/header.mjs
import { createRequire } from "node:module";
import { writeFileSync } from "node:fs";
const { Resvg } = createRequire(`${process.cwd()}/`)("@resvg/resvg-js");

const W = 1040, H = 240, STEP = 13;
let dots = "";
for (let c = 0; c * STEP < W; c++) {
  const x = c * STEP + STEP / 2;
  const t = x / W;
  if (x < 236) continue; // room for the logo
  // Quiet behind the logo, louder to the right.
  const loud = Math.min(1, Math.max(0, (t - 0.26) / 0.3));
  const wave = (0.52 + 0.3 * Math.sin(t * 17) + 0.22 * Math.sin(t * 41 + 1.3)) * loud * 104;
  for (let y = H / 2 % STEP; y < H; y += STEP) {
    const inside = 1 - Math.abs(y - H / 2) / Math.max(1, wave);
    if (inside > 0) dots += `<circle cx="${x}" cy="${y}" r="${(1.3 + 4 * Math.sqrt(inside)).toFixed(2)}"/>`;
  }
}
const mark = `<path d="M4 0H11A4 4 0 0 1 15 4V19.6C15 21.5 17.3 22.4 18.6 21L37.4 1.3A4 4 0 0 1 40.3 0H41A4 4 0 0 1 45 4V8.5A4 4 0 0 1 43.9 11.3L23.4 33.6A4.5 4.5 0 0 1 20.1 35H4A4 4 0 0 1 0 31V4A4 4 0 0 1 4 0Z"/><circle cx="38.5" cy="28.5" r="6.5"/>`;
const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}"><rect width="${W}" height="${H}" fill="#b5d6ff"/><g fill="#0c2142">${dots}<g transform="translate(64 78) scale(2.4)">${mark}</g></g></svg>`;
writeFileSync(new URL("./header.png", import.meta.url), new Resvg(svg).render().asPng());
