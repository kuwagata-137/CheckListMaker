// html-to-docx が使う crypto.randomFillSync を、ブラウザの crypto.getRandomValues で代える
module.exports = {
  randomFillSync: (a) => globalThis.crypto.getRandomValues(a),
  randomBytes: (n) => globalThis.crypto.getRandomValues(new Uint8Array(n)),
};
