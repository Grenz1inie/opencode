export const reviews = {
  reviewCount: 2,
  averageRating: 4.5,
  items: [
    { customerName: "Rowan Lee", rating: 5, orderDate: "2026-11-17", comments: "Pickup was ready early" },
    { customerName: "Marin Wu", rating: 4, orderDate: "2026-11-19", comments: "Helpful counter staff" },
  ],
}

export const empty = { reviewCount: 0, averageRating: 0, items: [] }

export const markers = (source: "MCP" | "LOCAL") => ({
  shared: source + "_SHARED_33",
  userOnly: source + "_USER_33",
  modelOnly: source + "_MODEL_33",
  hidden: source + "_HIDDEN_33",
  defaulted: source + "_DEFAULT_33",
  extra: source + "_UNDECLARED_33",
})
