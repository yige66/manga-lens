let prompt = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => { prompt += chunk; });
process.stdin.on("end", () => {
  const japanese = prompt.includes('"sourceLang":"auto"') && prompt.includes('"targetLang":"ja"');
  if (process.argv[2]) {
    const hasGlossary = prompt.includes('"from":"Akira","to":"晶"');
    const zh = japanese && hasGlossary ? "こんにちは" : "你好";
    if (prompt.includes('"source":"WAIT!"')) {
      process.stdout.write(JSON.stringify({ entries: [{ id: 0, src: "WAIT!", zh: "" }], skippedBlocks: [0] }));
      return;
    }
    if (prompt.includes('"box"') && prompt.includes('"lines"')) {
      process.stdout.write(JSON.stringify({ lines: [{ en: "Hello", zh, box: [715, 512, 88, 117] }] }));
      return;
    }
    process.stdout.write(JSON.stringify({ entries: [{ id: 99, src: "?", zh: "?" }, { id: 0, src: "Hello", zh }] }));
  } else if (prompt.includes("Hello")) {
    process.stdout.write(japanese ? "こんにちは" : "你好");
  }
});
