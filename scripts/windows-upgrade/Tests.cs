using Microsoft.Win32;
using System;
using System.Diagnostics;
using System.IO;

namespace T3Upgrade
{
    // Compiled into the test harness only, with its own HKCU subtree and synthetic data.
    static class Tests
    {
        static void Pass(bool passed, string name)
        {
            if (!passed) throw new Exception(name);
            Console.WriteLine("PASS " + name);
        }

        static void Refuses(Action test, string message)
        {
            try { test(); }
            catch (Stop) { Pass(true, message); return; }
            throw new Exception(message);
        }

        public static void Main(string[] args)
        {
            Upgrade.EnableLongPaths();
            var key = @"Software\T3UpgradeFixture-" + Guid.NewGuid().ToString("N");
            try
            {
                using (var hive = Registry.CurrentUser.CreateSubKey(key))
                    Exercise(hive, args[0]);
            }
            finally { Registry.CurrentUser.DeleteSubKeyTree(key, false); }
        }

        static void Exercise(RegistryKey hive, string root)
        {
            var home = Path.Combine(root, @"profile\.t3");
            var roaming = Path.Combine(root, "roaming");
            var app = new Installation(hive, Path.Combine(root, "local"), roaming, home);
            var exe = Path.Combine(app.Program, Files.App);
            var database = Path.Combine(home, @"userdata\statev2.sqlite");
            var account = Path.Combine(home, @"accounts\example\metadata");
            var preference = Path.Combine(roaming, @"t3code-v2\Local State");
            var shortcut = Path.Combine(root, "desktop", Files.Product + ".lnk");
            var deep = @"userdata\providers\" + new string('p', 145) + @"\source";
            foreach (var file in new[] { database, database + "-wal", database + "-shm", account, preference, shortcut,
                Path.Combine(home, deep), Path.Combine(home, "usage-host-id"),
                Path.Combine(app.Program, Files.Uninstaller), Path.Combine(app.Program, "extra.txt"),
                Path.Combine(app.Program, @"resources\app.asar"), Path.Combine(app.Program, @"resources\server.asar") })
            {
                Directory.CreateDirectory(Path.GetDirectoryName(file));
                File.WriteAllText(file, "before");
            }
            File.Copy(Path.Combine(root, "old.exe"), exe);
            Refuses(() => new Transaction(app), "Missing registration cannot trigger a second install.");
            using (var identity = hive.CreateSubKey(Installation.InstallKey))
            using (var info = hive.CreateSubKey(Installation.UninstallKey))
            {
                identity.SetValue("InstallLocation", app.Program);
                info.SetValue("DisplayIcon", exe + ",0");
                info.SetValue("UninstallString", "\"" + Path.Combine(app.Program, Files.Uninstaller) + "\" /currentuser");
            }
            app.SetVersion("0.1.16", 1234);
            var original = Files.Fingerprint(app.Program);
            using (var identity = hive.OpenSubKey(Installation.InstallKey, true))
            {
                identity.SetValue("InstallLocation", root);
                Refuses(() => new Transaction(app), "A different installation path is refused.");
                identity.SetValue("InstallLocation", app.Program);
            }
            using (var process = Process.Start(new ProcessStartInfo(exe) {
                UseShellExecute = false, CreateNoWindow = true, RedirectStandardInput = true
            }))
            {
                try { Refuses(app.RequireIdle, "Running target blocks installation without terminating it."); }
                finally { process.StandardInput.Close(); process.WaitForExit(); }
            }
            using (File.Open(database, FileMode.Open, FileAccess.ReadWrite, FileShare.ReadWrite))
                Refuses(() => new Transaction(app).Run(_ => { }), "An active SQLite writer blocks the upgrade.");
            Refuses(() => Files.CheckPath(Path.Combine(home, @"userdata\external")), "Linked root is rejected.");

            var race = new Transaction(app);
            Refuses(() => race.Run(message => {
                if (message.StartsWith("Staging")) File.AppendAllText(database, "changed");
            }), "A profile change after backup prevents the swap.");
            Pass(!File.Exists(Path.Combine(race.Backup, "ready")) && Files.Fingerprint(app.Program) == original,
                "A failed backup leaves the application and registration in place.");
            File.WriteAllText(database, "before");

            var upgrade = new Transaction(app);
            bool held = false;
            upgrade.Run(message => {
                if (!message.StartsWith("Installing")) return;
                try { using (File.Open(database, FileMode.Open, FileAccess.ReadWrite, FileShare.ReadWrite)) { } }
                catch (IOException) { held = true; }
            });
            Pass(held, "The profile remains exclusively locked across the directory swap.");
            int size;
            Pass(app.CheckVersion(out size) == "0.1.17" &&
                File.ReadAllText(Path.Combine(app.Program, @"resources\server.asar")) == "fixture server",
                "Upgrade installs and registers the new x64 payload.");
            Pass(File.ReadAllText(Path.Combine(app.Program, Files.Uninstaller)) == "before" &&
                File.ReadAllText(shortcut) == "before", "Uninstaller and shortcut are preserved.");
            Pass(Directory.GetAccessControl(upgrade.Backup).AreAccessRulesProtected,
                "Private snapshot has a protected access control list.");
            var saved = Path.Combine(upgrade.Backup, "profiles");
            foreach (var relative in new[] { @"userdata\statev2.sqlite", @"userdata\statev2.sqlite-wal",
                @"userdata\statev2.sqlite-shm", deep, @"accounts\example\metadata", @"t3code-v2\Local State", "usage-host-id" })
                if (File.ReadAllText(Path.Combine(saved, relative)) != "before") throw new Exception("Profile mismatch");
            Pass(!Directory.Exists(Path.Combine(saved, @"userdata\external")) &&
                File.ReadAllText(Path.Combine(root, @"outside\marker")) == "unchanged",
                "Profile snapshot includes SQLite sidecars, accounts and long paths, and skips junctions.");
            File.WriteAllText(database, "after");
            var rollback = new Transaction(app);
            Pass(rollback.Restore && !rollback.Interrupted, "Relaunch offers manual rollback.");
            var savedApp = Path.Combine(rollback.Backup, @"program\extra.txt");
            File.WriteAllText(savedApp, "tampered");
            Refuses(() => rollback.Run(_ => { }), "Tampered backup is refused.");
            File.WriteAllText(savedApp, "before");
            using (var info = hive.OpenSubKey(Installation.UninstallKey, true))
            {
                info.SetValue("DisplayVersion", "0.1.18");
                Refuses(() => rollback.Run(_ => { }), "A newer installer blocks a stale rollback.");
                info.SetValue("DisplayVersion", "0.1.17");
            }
            rollback.Run(_ => { });
            Pass(Files.Fingerprint(app.Program) == original && app.CheckVersion(out size) == "0.1.16" &&
                size == 1234 && File.ReadAllText(database) == "after",
                "Manual rollback restores exact program and registration, retaining later data.");

            var failed = new Transaction(app);
            Refuses(() => failed.Run(message => {
                if (message.StartsWith("Validating")) File.AppendAllText(Path.Combine(app.Program, @"resources\app.asar"), "bad");
            }), "Post-swap integrity failure is detected.");
            Pass(Files.Fingerprint(app.Program) == original && app.CheckVersion(out size) == "0.1.16" &&
                File.Exists(Path.Combine(failed.Backup, "restored")), "Validation failure automatically rolls back.");

            var interrupted = new Transaction(app);
            interrupted.Run(_ => { });
            Directory.Move(app.Program, Path.Combine(interrupted.Backup, "staged"));
            File.Delete(Path.Combine(interrupted.Backup, "complete"));
            var recover = new Transaction(app);
            Pass(recover.Interrupted, "Restart detects an interrupted swap when the install directory is absent.");
            recover.Run(_ => { });
            Pass(Files.Fingerprint(app.Program) == original && app.CheckVersion(out size) == "0.1.16" &&
                File.ReadAllText(account) == "before", "Interrupted swap recovers the original application.");
        }
    }
}
