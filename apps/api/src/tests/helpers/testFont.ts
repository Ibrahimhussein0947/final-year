import path from 'node:path';
import { GlobalFonts } from '@napi-rs/canvas';

/**
 * The font tests draw "scanned" documents with. Never rely on the machine's own fonts: on a Linux CI machine
 * `sans-serif` can match nothing, which draws a blank picture that OCR cannot read. Liberation Sans ships with pdf.js.
 */
export const TEST_FONT = 'EtTestSans';

const dir = path.join(path.dirname(require.resolve('pdfjs-dist/package.json')), 'standard_fonts');
for (const file of ['LiberationSans-Regular.ttf', 'LiberationSans-Bold.ttf']) {
  if (!GlobalFonts.registerFromPath(path.join(dir, file), TEST_FONT)) throw new Error(`Could not load the test font ${file}`);
}
