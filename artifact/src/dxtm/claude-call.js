// Claude を呼ぶ関数（DXTM.claudeCall）。画面に依存しない処理。
// 仕様: 機能構成見直し.md 11-13（Claude を呼ぶ関数は共通基盤に 1 つだけ作り、［Claudeに指示する］と 4半期工程表の Claude への指示で使う）、
// タスク管理.md 5-5（sample.json を cache: false で呼ぶ。「じっくり考えてもらう」の時は modelTier: "complex"）。
// 既存アプリ（タスク管理_会社用_引継ぎ.zip の index.html 4696〜4699 行、6831〜6845 行、6906〜6908 行、6943〜6949 行）を移した。
// どの機能からも使うため、機能ごとの言葉（タスク・工程など）を入れない。
// 表示文は既存アプリと同じ。not_granted だけは、日本語表現の検査（NG パターン 25 番）に合わせて「出たら」を「表示されたら」に変えた。
//
// 関数一覧
//   getSample(runtime)                         runtime.use("sample") の結果。使えない時は null（runtime の省略時は globalThis.claude）
//   askJson(sample, prompt, { complex, signal, images })  sample.json で問い合わせ、返事（JSON）を返す
//   imageLimits(sample)                        sample.limits() の images（maxCount・mediaTypes・maxInputBytes）。使えない時は null
//   errorText(code)                            エラーコード（またはエラー）の表示文
//   isCancelled(error)                         ［止める］で中止したエラーか
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else (root.DXTM = root.DXTM || {}).claudeCall = factory();
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";
  const ERROR_TEXT = Object.freeze({
    image_rejected: "添付した画像を読み込めませんでした。別の写真でお試しください。",
    images_unavailable: "この画面では画像を送れません。画像を外して、もう一度お試しください。",
    not_granted: "Claudeの利用が許可されていません。許可の確認が表示されたら「許可」を選んでください。",
    session_expired: "ログインの有効期限が切れています。ページを開き直してください。",
    rate_limited: "短い時間に使いすぎたか、使用量の上限に達した可能性があります。しばらく待ってから、もう一度お試しください。",
    invalid_json: "Claudeの返事をうまく読み取れませんでした。言い方を変えるか、もう一度お試しください。",
    empty_completion: "Claudeから返事がありませんでした。もう一度お試しください。",
    refused: "この依頼にはClaudeが応じませんでした。言い方を変えてお試しください。",
    prompt_too_large: "データが大きすぎて送れませんでした。対象の手順か添付資料を減らして、もう一度お試しください。",
    sampling_disabled: "このアカウントではClaudeを呼び出せません。ログインしているアカウントを確かめてください。",
    capability_disabled: "この画面ではClaudeを呼び出せません。ページを開き直してください。",
    upstream_error: "通信に失敗しました。もう一度お試しください。",
  });
  const FALLBACK_TEXT = "うまくいきませんでした。もう一度お試しください。";

  // 既存アプリと同じく、json 関数がある時だけ使える（4699 行）
  async function getSample(runtime = globalThis.claude) {
    if (!runtime || typeof runtime.use !== "function") return null;
    try {
      const sample = await runtime.use("sample");
      return sample && typeof sample.json === "function" ? sample : null;
    } catch (e) {
      return null;
    }
  }

  function askJson(sample, prompt, options) {
    const opts = options || {};
    const call = { modelTier: opts.complex ? "complex" : "default", cache: false };
    if (opts.signal) call.signal = opts.signal;
    if (opts.images && opts.images.length) call.images = opts.images;
    return sample.json(prompt, call);
  }

  async function imageLimits(sample) {
    if (!sample || typeof sample.limits !== "function") return null;
    try {
      const limits = await sample.limits();
      const images = limits && limits.images;
      // 形の違う値（mediaTypes の配列や maxCount がない）の時は、画像を送れないものとして扱う。
      return images && Array.isArray(images.mediaTypes) && Number.isFinite(images.maxCount) ? images : null;
    } catch (e) {
      return null;
    }
  }

  function errorText(code) {
    const key = code && typeof code === "object" ? code.code : code;
    return (key && ERROR_TEXT[key]) || FALLBACK_TEXT;
  }

  const isCancelled = (error) => !!error && (error.code === "cancelled" || error.name === "AbortError");

  return { ERROR_TEXT, getSample, askJson, imageLimits, errorText, isCancelled };
});
