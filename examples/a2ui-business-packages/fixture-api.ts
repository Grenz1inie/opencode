type BookingInput = { reference: string; date: string }

type Booking = {
  confirmation: string
  routeName: string
  departOn: string
  serviceNumber: string
  timeWindow: string
  amount: number
  status: string
}

type RequestRecord = { method: string; path: string; input: BookingInput; result: Booking }

export function serveFixture(port: number, record: (request: RequestRecord) => void) {
  return Bun.serve({
    hostname: "127.0.0.1",
    port,
    fetch(request) {
      const url = new URL(request.url)

      if (request.method !== "GET" || url.pathname !== "/bookings") return new Response(null, { status: 404 })

      const reference = url.searchParams.get("reference")
      const date = url.searchParams.get("date")

      if (!reference || !date || url.searchParams.size !== 2) return new Response(null, { status: 400 })

      const result = {
        confirmation: "PARTNER-" + reference,
        routeName: "杭州 → 成都",
        departOn: date,
        serviceNumber: "FB205",
        timeWindow: "15:30–17:55",
        amount: 920,
        status: "found",
      }

      record({ method: request.method, path: url.pathname, input: { reference, date }, result })

      return Response.json(result)
    },
  })
}

if (import.meta.main) {
  const server = serveFixture(45976, (request) => console.log(JSON.stringify(request)))

  console.log(server.url.origin)
}
