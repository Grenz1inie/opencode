import { A2uiSurface, type LitComponentApi } from "@a2ui/lit"
import { MessageProcessor } from "@a2ui/web_core"
import { basicCatalog } from "@a2ui/web_core/catalogs/basic/v1"
import template from "../extension/uiWidgets/flightReceipt/flightReceipt.json"
import receipt from "./receipt.json"

if (template.version !== "1.0") throw new Error("Expected an A2UI v1.0 receipt template")

const catalog = basicCatalog.derive<LitComponentApi>({ catalogId: basicCatalog.id })
const processor = new MessageProcessor([catalog])
const surfaceId = "receipt"

processor.processMessages([{
  version: template.version,
  createSurface: {
    surfaceId,
    catalogId: template.catalogId,
    components: template.body,
    dataModel: receipt,
  },
}])

const surface = processor.getSurface(surfaceId)

if (!surface) throw new Error("A2UI did not create the receipt surface")

const preview = new A2uiSurface()
preview.surface = surface
document.body.append(preview)
