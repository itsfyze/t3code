import * as NodeModule from "node:module";
import * as NodeURL from "node:url";

// The Windows fork needs explicit package resolution in pnpm worktrees.
// Leave the native resolver in charge on Linux and macOS.
export function windowsBundleResolver(
  configUrl: string,
  resolveModule: (id: string) => string,
  isDesktopExternal?: (id: string) => boolean,
) {
  const fromConfig = NodeModule.createRequire(configUrl);
  const directory = NodeURL.fileURLToPath(new URL(".", configUrl));
  return {
    name: "local-windows-resolver",
    resolveId(id: string, importer?: string) {
      // oxlint-disable-next-line t3code/no-global-process-runtime -- Runs during bundler configuration, outside the Effect runtime.
      if (process.platform !== "win32") return;
      const importerPath = importer?.replaceAll("\\", "/");
      if (
        (isDesktopExternal &&
          importerPath?.includes("/apps/desktop/src/") &&
          !id.startsWith(".") &&
          !id.startsWith("node:") &&
          !isDesktopExternal(id)) ||
        (isDesktopExternal && id === "gt-i18n") ||
        id.startsWith("@t3tools/") ||
        id.startsWith("@anthropic-ai/")
      ) {
        try {
          return NodeURL.fileURLToPath(resolveModule(id)).replaceAll("\\", "/");
        } catch {
          // Fall through to the importer's dependency tree.
        }
      }
      if (!(
        id === "effect" ||
        id.startsWith("effect/") ||
        id.startsWith("@effect/platform-node") ||
        id.startsWith("@t3tools/") ||
        id === "@clerk/electron/preload"
      ))
        return;
      try {
        const file = fromConfig
          .resolve(id, {
            paths: [
              ...(importerPath ? [importerPath.slice(0, importerPath.lastIndexOf("/"))] : []),
              directory,
            ],
          })
          .replaceAll("\\", "/");
        return id === "@clerk/electron/preload"
          ? file.replace("/cjs/", "/esm/").replace(".cjs", ".js")
          : file;
      } catch {
        return;
      }
    },
  };
}
