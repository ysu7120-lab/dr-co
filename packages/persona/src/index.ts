export { parsePack, loadPacks, PackSchema, type Pack, type PackAgent, type PackError } from "./pack.js";
export { recommend, countDocsMentioning, type Recommendation } from "./recommend.js";
export { placeAgents, applyPacks, selectedPackIds, storedPlacements, lensOf, personaPrompt, type Placement, type DbUnit } from "./place.js";
export { loginGuidance, type Guidance } from "./guidance.js";
export { runFirstBriefing, type FirstBriefingResult } from "./first.js";
export { ensurePersonaSchema } from "./schema.js";
