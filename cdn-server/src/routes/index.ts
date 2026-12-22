/**
 * Routes Index
 *
 * Aggregates all route modules for clean importing.
 */

import playerimport from "./playerimport.ts";
import cpipeRoutes from "./cpipe.ts";
import easycdnRoutes from "./easycdn.ts";
import cdnRoutes from "./cdn.ts";
import cdnUploadRoutes from "./cdnUpload.ts";

export {
	playerimport,
    cpipeRoutes,
	easycdnRoutes,
	cdnRoutes,
	cdnUploadRoutes
};
