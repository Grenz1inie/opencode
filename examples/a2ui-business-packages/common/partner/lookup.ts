export async function lookup({ reference, date }: { reference: string; date: string }) {
  const url = new URL("/bookings", process.env.PARTNER_BOOKING_ORIGIN ?? "http://127.0.0.1:45976")
  url.search = new URLSearchParams({ reference, date }).toString()
  const response = await fetch(url)
  if (!response.ok) throw new Error("查询失败 " + response.status)
  const booking = await response.json()
  return { booking, status: booking.status }
}
