import type { LitComponentApi } from "@a2ui/lit"
import { AgentFunction } from "@a2ui/web_core"
import { basicCatalog } from "@a2ui/web_core/catalogs/basic/v1"

// Use the same Basic Catalog subset as ActionA2uiWidget in native chat.
export const catalog = basicCatalog.derive<LitComponentApi>({
  catalogId: basicCatalog.id,
  components: ["Button", "Column", "DateTimeInput", "Row", "Text"],
  functions: ["formatString", "not"],
}).copyWith({
  agentFunctions: [new AgentFunction({
    name: "runAction",
    description: "Request the operation declared by the OpenCode Action bound to this Widget.",
    requiresUserActivation: true,
    schema: {
      type: "object",
      properties: { operation: { type: "string" } },
      required: ["operation"],
      additionalProperties: false,
    },
    handler: () => undefined,
  })],
})
