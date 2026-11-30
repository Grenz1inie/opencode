import preview from "./index.html"

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: Number(Bun.argv[2] ?? 4370),
  development: false,
  routes: { "/": preview },
})

console.log(server.url.href)
