/**
 * Legal Workbench frontend API client barrel.
 * Decomposed into cohesive domain modules under `web/src/lib/legal/`.
 */

export * from './legal/types-core';
export * from './legal/constants';
export * from './legal/types-litigation';
export * from './legal/phase6Api';

import { legalCoreApi } from './legal/client-core';
import { legalPhase6Api } from './legal/phase6Api';

export const legalApi = {
  ...legalCoreApi,
  ...legalPhase6Api,
};
