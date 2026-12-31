let prompt = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => { prompt += chunk; });
process.stdin.on("end", () => {
  const japanese = prompt.includes('"sourceLang":"auto"') && prompt.includes('"targetLang":"ja"');
  if (process.argv[2]) {
    const hasGlossary = prompt.includes('"from":"Akira","to":"晶"');
    const zh = japanese && hasGlossary ? "こんにちは" : "你好";
    process.stdout.write(JSON.stringify({ entries: [{ id: 99, src: "?", zh: "?" }, { id: 0, src: "Hello", zh }] }));
  } else if (prompt.includes("Hello")) {
    process.stdout.write(japanese ? "こんにちは" : "你好");
  }
});
