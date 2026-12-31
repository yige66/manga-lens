let prompt = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => { prompt += chunk; });
process.stdin.on("end", () => {
  if (process.argv[2]) {
    process.stdout.write(JSON.stringify({ entries: [{ id: 99, src: "?", zh: "?" }, { id: 0, src: "Hello", zh: "你好" }] }));
  } else if (prompt.includes("Hello")) {
    process.stdout.write("你好");
  }
});
