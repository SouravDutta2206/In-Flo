import { getFamilyIdForProvider } from "@/shared/providers/provider-families"
import type { Model } from "@/shared/contracts/models"
import { getProviderDisplayName } from "@/shared/providers/display-name"

export function scoreModelSearch(
  model: Model,
  query: string,
  isFavorite: boolean,
  customLabels: Readonly<Record<string, string>>
): number {
  const q = query.trim().toLowerCase()
  if (!q) return 0
  const name = model.name.toLowerCase()
  const id = model.model_id.toLowerCase()
  const provider = getProviderDisplayName(model.provider, customLabels).toLowerCase()
  const rawProvider = model.provider.toLowerCase()
  const familyId = getFamilyIdForProvider(model.provider)
  const familyName = getProviderDisplayName(familyId, customLabels).toLowerCase()
  const acpTag = model.provider.startsWith("acp:") ? "acp" : "api"

  let score = -1
  if (name === q || id === q) score = 1000
  else if (name.startsWith(q)) score = 850
  else if (id.startsWith(q)) score = 800
  else if (name.includes(q)) score = 650 - name.indexOf(q)
  else if (id.includes(q)) score = 550 - id.indexOf(q)
  else if (provider.includes(q) || rawProvider.includes(q) || familyName.includes(q) || acpTag === q) {
    score = 400
  } else {
    const haystack = `${name} ${id} ${provider} ${familyName} ${acpTag}`
    let qi = 0
    for (let i = 0; i < haystack.length && qi < q.length; i++) {
      if (haystack[i] === q[qi]) qi++
    }
    if (qi === q.length) score = 200
  }

  if (score < 0) return -1
  return score + (isFavorite ? 120 : 0)
}
