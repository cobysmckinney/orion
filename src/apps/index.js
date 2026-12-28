// One account service per process. The desktop, conversations and
// scheduler all consult the same set of saved sign-ins.
import { createAppAccounts } from "./accounts.js";
import { createAppService } from "./service.js";
import { GOOGLE_APP, googleAccess } from "./google.js";
import { WORK_APPS } from "./work.js";
import { SERVICES_APPS } from "./services.js";
import { COLLABORATION_APPS } from "./collaboration.js";
import { DESIGN_APPS } from "./design.js";
import { HOSTING_APPS } from "./hosting.js";
import { OPERATIONS_APPS } from "./operations.js";
import { TANIUM_APP } from "./tanium.js";

export const APP_CATALOG = [GOOGLE_APP, ...WORK_APPS, ...SERVICES_APPS,
  ...COLLABORATION_APPS, ...DESIGN_APPS, ...HOSTING_APPS, ...OPERATIONS_APPS, TANIUM_APP];
export const appService = createAppService({ catalog: APP_CATALOG, accounts: createAppAccounts(), googleAccess });
