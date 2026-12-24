/** Enough to read the small print of a paper form. */
const LONGEST_SIDE = 1800;
/** What the database takes at most, and a little less. */
const MOST_BYTES = 500_000;

/**
 * Draws a photo anew as a JPEG of up to 500 KB, and gives it back as base64. Only the picture
 * itself is drawn, so the place and time that a phone writes into its photos stay behind.
 * @param {Blob} file
 * @returns {Promise<string>}
 */
export async function smallPhoto(file) {
  let picture;
  try {
    picture = await createImageBitmap(file);
  } catch {
    throw new Error('This file is not a photo that the browser can open. Choose a JPEG or PNG file.');
  }
  const canvas = document.createElement('canvas');
  const context = canvas.getContext('2d');
  for (let longest = LONGEST_SIDE; longest > 300; longest *= 0.8) {
    const scale = Math.min(1, longest / Math.max(picture.width, picture.height));
    canvas.width = Math.max(1, Math.round(picture.width * scale));
    canvas.height = Math.max(1, Math.round(picture.height * scale));
    context.fillStyle = '#fff'; // a JPEG has no see-through parts
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(picture, 0, 0, canvas.width, canvas.height);
    for (const quality of [0.85, 0.7, 0.5]) {
      const small = await new Promise((done) => canvas.toBlob(done, 'image/jpeg', quality));
      if (small && small.size <= MOST_BYTES) return base64(small);
    }
  }
  throw new Error("This photo can't be made small enough. Take it again, of the form alone.");
}

const base64 = (blob) => new Promise((done, fail) => {
  const reader = new FileReader();
  reader.onload = () => done(reader.result.slice(reader.result.indexOf(',') + 1));
  reader.onerror = () => fail(new Error('The photo could not be read. Try again.'));
  reader.readAsDataURL(blob);
});
