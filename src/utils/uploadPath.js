import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const backendRoot = path.resolve(__dirname, '../..')

/**
 * Resolves the root directory for uploaded media files.
 * - Honors `process.env.UPLOAD_PATH` when configured (supports both absolute paths
 *   for external persistent storage and relative paths resolved from backendRoot).
 * - Defaults to `<backendRoot>/uploads` so Render and local development remain unchanged.
 */
export function getUploadsRoot() {
  const configured = (process.env.UPLOAD_PATH || '').trim()
  if (!configured) {
    return path.resolve(backendRoot, 'uploads')
  }
  return path.isAbsolute(configured)
    ? path.resolve(configured)
    : path.resolve(backendRoot, configured)
}

/**
 * Safely verifies that the configured uploads directory (and its images/videos/documents
 * subdirectories) can be created and written to, without modifying or deleting any
 * existing uploaded files. Also detects if the resolved path sits inside an ephemeral
 * Hostinger `hbuilds` release directory.
 */
export function verifyUploadsStorage() {
  const uploadsRoot = getUploadsRoot()
  const subdirs = ['images', 'videos', 'documents'].map((dir) => path.join(uploadsRoot, dir))
  const isInsideHbuilds = /[/\\]hbuilds[/\\]/i.test(uploadsRoot)

  try {
    for (const dir of [uploadsRoot, ...subdirs]) {
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true })
      }
    }

    const probeFile = path.join(uploadsRoot, `.write-probe-${process.pid}-${Date.now()}.tmp`)
    fs.writeFileSync(probeFile, 'ok')
    fs.unlinkSync(probeFile)

    return {
      ok: true,
      writable: true,
      isInsideHbuilds,
      uploadsRoot,
      warning: isInsideHbuilds
        ? 'Configured uploads directory is inside Hostinger hbuilds/ and will NOT persist across redeployments. Set UPLOAD_PATH to a verified persistent directory outside hbuilds/ or use external object storage.'
        : null,
    }
  } catch (error) {
    return {
      ok: false,
      writable: false,
      isInsideHbuilds,
      uploadsRoot,
      error: error.message,
      warning: `Uploads storage at "${uploadsRoot}" is not writable: ${error.message}`,
    }
  }
}
