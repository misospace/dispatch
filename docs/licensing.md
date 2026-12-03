# Licensing and corresponding source

Dispatch is licensed under [AGPL-3.0-only](../LICENSE). Commercial and private use are permitted under its terms. Independent third-party components retain their respective licenses.

Distributors must convey required notices and complete corresponding source under the applicable licenses. Operators of modified versions supporting remote network interaction must prominently offer the actual deployed version's corresponding source to remote users at no charge under AGPL section 13. Provide the exact deployed modifications, required build and installation scripts and other required corresponding source; linking upstream main is not sufficient for a modified deployment. No secrets or unrelated repositories need to be published.

Canonical source: https://github.com/misospace/dispatch. Match releases to their exact source revision. Image license metadata describes Dispatch, not the independent OS packages or tools packaged with it.

The Prisma CLI ships inside the published images because the runner container starts with `prisma migrate deploy`. Its Studio feature pulled in elkjs 0.11.1 (EPL-2.0) through @prisma/studio-core 0.33.0, and a filesystem audit confirmed elkjs was present in both the runner and the MCP image before the fix. No Dispatch source code imports elkjs or @prisma/studio-core, and Studio has no role in either image.

No stable Prisma release omits that dependency: 7.10.1 is the newest 7.x, every @prisma/studio-core release up to 0.37.0 pins elkjs 0.11.1, and Prisma 8 exists only as release candidates. The shipped images therefore exclude Studio (dispatch#1723). Both Docker dependency stages replace @prisma/studio-core with an empty stub and delete elkjs. The stub is needed because the Prisma CLI loads Studio's data modules at startup, so simply deleting the package would break migrations at container boot. Running `prisma studio` inside a published image now fails with a module-not-found error; local development keeps Studio through `npm run db:studio`. The image build workflow asserts elkjs is absent from both image filesystems, and a repository test keeps the removal layer and the dependency chain pinned. When a stable Prisma release no longer depends on elkjs, the removal layer becomes inert and can be deleted; the workflow asserts stay as regression guards.

A dependency-tree relationship alone does not establish a combined work or complete redistribution compliance.

Automating version-specific source offers and verifying actual published artifacts are separate follow-up work, not completed by this license declaration.
