using Microsoft.Win32;
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;

namespace T3Upgrade
{
    sealed class Installation
    {
        // electron-builder derives this NSIS key from the desktop app ID.
        const string Id = "e9197887-efb3-55e0-985e-d6d3b5dd594a";
        const string Missing = "This upgrade requires the registered per-user T3 Code (Beta) installation.";
        const string Busy = "Save your work, quit T3 Code completely and stop any T3 server using this profile. Then reopen this upgrade.";
        readonly RegistryKey user;
        readonly string home;
        readonly string roaming;
        public readonly string Program;
        public readonly string Backups;
        internal const string InstallKey = @"Software\" + Id;
        internal const string UninstallKey = @"Software\Microsoft\Windows\CurrentVersion\Uninstall\" + Id;

        public Installation(RegistryKey user, string local, string roaming, string home)
        {
            this.user = user;
            this.home = home;
            this.roaming = roaming;
            Program = Path.Combine(local, "Programs", "t3code");
            Backups = Path.Combine(local, "T3Code-Backups");
        }

        public static Installation Current()
        {
            var home = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".t3");
            var custom = Environment.GetEnvironmentVariable("T3CODE_HOME");
            Stop.Unless(String.IsNullOrWhiteSpace(custom) || Same(custom, home),
                "This upgrade only supports the default T3 Code home folder.");
            return new Installation(Registry.CurrentUser,
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), home);
        }

        static bool Same(string a, string b)
        {
            return String.Equals(a, b, StringComparison.OrdinalIgnoreCase);
        }

        public void CheckRegistration()
        {
            Files.CheckPath(Program);
            Files.CheckPath(Backups);
            using (var identity = user.OpenSubKey(InstallKey))
            using (var info = user.OpenSubKey(UninstallKey))
                Stop.Unless(identity != null && info != null
                    && Same(identity.GetValue("InstallLocation") as string, Program)
                    && Same(info.GetValue("DisplayIcon") as string, Path.Combine(Program, Files.App) + ",0")
                    && Same(info.GetValue("UninstallString") as string,
                        "\"" + Path.Combine(Program, Files.Uninstaller) + "\" /currentuser"), Missing);
        }

        public string CheckVersion(out int size)
        {
            CheckRegistration();
            Files.CheckPath(Path.Combine(Program, Files.Uninstaller));
            using (var info = user.OpenSubKey(UninstallKey))
            {
                var version = info.GetValue("DisplayVersion") as string;
                Version parsed;
                Stop.Unless(Version.TryParse(version, out parsed) && parsed.Build >= 0 && parsed.ToString(3) == version
                    && Same(info.GetValue("DisplayName") as string, Files.Product + " " + version)
                    && File.Exists(Path.Combine(Program, Files.Uninstaller)), Missing);
                Files.CheckApp(Program, version);
                size = (int)info.GetValue("EstimatedSize");
                return version;
            }
        }

        public void CheckRecoveryVersion(string original)
        {
            CheckRegistration();
            using (var info = user.OpenSubKey(UninstallKey))
            {
                var version = info.GetValue("DisplayVersion") as string;
                Stop.Unless(version == original || version == Build.Version,
                    "Another installer changed the registered version. Keep the backup and check the installation.");
            }
        }

        public void SetVersion(string version, int size)
        {
            CheckRegistration();
            using (var info = user.OpenSubKey(UninstallKey, true))
            {
                info.SetValue("DisplayName", Files.Product + " " + version);
                info.SetValue("DisplayVersion", version);
                info.SetValue("EstimatedSize", size);
                info.Flush();
            }
            int written;
            Stop.Unless(CheckVersion(out written) == version && written == size, Files.Invalid);
        }

        public void RequireIdle()
        {
            using (LockProfile()) { }
        }

        // Keep the existing databases exclusive while moving program files and updating HKCU.
        // The launcher and the server can both open the profile independently.
        sealed class ProfileLock : IDisposable
        {
            readonly List<FileStream> streams = new List<FileStream>();

            public void Acquire(string file)
            {
                Files.CheckPath(file);
                if (!File.Exists(file)) return;
                try { streams.Add(File.Open(file, FileMode.Open, FileAccess.Read, FileShare.None)); }
                catch (IOException) { throw new Stop(Busy); }
            }

            public void Dispose()
            {
                foreach (var stream in streams) stream.Dispose();
            }
        }

        public IDisposable LockProfile()
        {
            foreach (var name in new[] { Files.Product, "Uninstall " + Files.Product, "t3-resource-monitor" })
                foreach (var process in Process.GetProcessesByName(name))
                    using (process)
                    {
                        try
                        {
                            Stop.Unless(!process.MainModule.FileName.StartsWith(Program + "\\", StringComparison.OrdinalIgnoreCase), Busy);
                        }
                        catch (InvalidOperationException) { if (!process.HasExited) throw new Stop(Busy); }
                        catch (System.ComponentModel.Win32Exception) { if (!process.HasExited) throw new Stop(Busy); }
                    }
            using (var check = new ProfileLock()) check.Acquire(Path.Combine(Program, Files.App));
            var guard = new ProfileLock();
            try
            {
                guard.Acquire(Path.Combine(home, "userdata", "statev2.sqlite"));
                guard.Acquire(Path.Combine(home, "userdata", "server-owner.sqlite"));
                guard.Acquire(Path.Combine(roaming, "t3code-v2", "Local State"));
                return guard;
            }
            catch
            {
                guard.Dispose();
                throw;
            }
        }

        IEnumerable<KeyValuePair<string, string>> ProfileFiles(Action skip)
        {
            foreach (var root in new[] { "userdata", "accounts", "bin", "usage-host-id", "t3code-v2" })
            {
                var source = Path.Combine(root == "t3code-v2" ? roaming : home, root);
                Files.CheckPath(source);
                if (!File.Exists(source) && !Directory.Exists(source)) continue;
                foreach (var file in Files.Walk(source, skip))
                    yield return new KeyValuePair<string, string>(file, root + file.Substring(source.Length));
            }
        }

        public Action Backup(string backup, long appSize, Action<string> report)
        {
            int skipped = 0;
            var files = ProfileFiles(() => skipped++).ToArray();
            var metadata = files.Select(pair => new FileInfo(pair.Key)).ToArray();
            var bytes = metadata.Sum(f => f.Length);
            var disk = new DriveInfo(Path.GetPathRoot(backup));
            Stop.Unless(disk.AvailableFreeSpace > bytes + appSize + 256 * 1024 * 1024,
                "There is too little disk space to back up your profiles and stage the application.");
            var destination = Path.Combine(backup, "profiles");
            long copied = 0;
            var progress = Stopwatch.StartNew();
            for (int i = 0; i < files.Length; i++)
            {
                Files.CopyVerified(files[i].Key, Path.Combine(destination, files[i].Value));
                copied += metadata[i].Length;
                if (progress.ElapsedMilliseconds < 500 && i + 1 != files.Length) continue;
                report(String.Format("Backing up and verifying profiles...\n{0:N0} of {1:N0} files, {2:N0} of {3:N0} MB",
                    i + 1, files.Length, copied / 1048576.0, bytes / 1048576.0));
                progress.Restart();
            }
            Action validate = () => Stop.Unless(files.SequenceEqual(ProfileFiles(() => { })) && metadata.All(before => {
                var now = new FileInfo(before.FullName);
                return now.Length == before.Length && now.LastWriteTimeUtc == before.LastWriteTimeUtc;
            }), "The T3 Code profile changed during backup. Quit all T3 Code processes and retry.");
            RequireIdle();
            validate();
            Files.WriteNew(Path.Combine(backup, "Recovery.txt"),
                "This backup is private and may include credentials. Do not share it.\r\n\r\n" +
                "Reopen the same upgrade executable to restore the original app and Windows registration. " +
                "It leaves newer conversations and account data in place.\r\n\r\n" +
                "Only if you need the pre-upgrade data, quit the app and T3 servers. First rename the current " +
                "versions of the folders or files you plan to restore, keeping them for recovery. Copy the " +
                "saved items from profiles back to their original locations. Restore t3code-v2 under %APPDATA% " +
                "and userdata, accounts, bin and usage-host-id under %USERPROFILE%\\.t3. Restore the entire " +
                "userdata folder together, including any SQLite journal, WAL and SHM files. Never merge old " +
                "databases with newer journal files. Use the original Windows account and computer.\r\n" +
                "External links are not followed or copied. The original profiles remain untouched. " +
                "Skipped link count: " + skipped + ".\r\n" +
                "Verified files: " + files.Length + ". Bytes: " + bytes + ".\r\n");
            return validate;
        }
    }
}
