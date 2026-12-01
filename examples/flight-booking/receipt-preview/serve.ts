import preview from "./index.html"

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: Number(Bun.argv[2] ?? 4370),
  development: false,
  routes: {
    "/": preview,
    "/third-party-a2ui-licenses.txt": new Response(
      Bun.file(new URL("../../../packages/app/public/third-party-a2ui-licenses.txt", import.meta.url)),
      { headers: { "Content-Type": "text/plain; charset=utf-8" } },
    ),
  },
})

console.log(server.url.href)
