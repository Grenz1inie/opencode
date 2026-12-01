import type { LitComponentApi } from "@a2ui/lit"
import { basicCatalog } from "@a2ui/web_core/catalogs/basic/v1"

// Use the same Basic Catalog subset as ActionA2uiWidget in native chat.
export const catalog = basicCatalog.derive<LitComponentApi>({
  catalogId: basicCatalog.id,
  components: ["Button", "Column", "Row", "Text"],
  functions: ["formatString", "not"],
})
