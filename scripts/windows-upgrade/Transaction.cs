using System;
using System.IO;
using System.Linq;

namespace T3Upgrade
{
    sealed class Transaction
    {
        readonly Installation target;
        readonly string original;
        readonly int originalSize;
        public readonly string Backup;
        public readonly bool Restore;
        public readonly bool Interrupted;

        string Saved { get { return Path.Combine(Backup, "program"); } }
        string Stage { get { return Path.Combine(Backup, "staged"); } }
        string Replaced { get { return Path.Combine(Backup, "replacement"); } }

        static bool Has(string dir, string name)
        {
            var path = Path.Combine(dir, name);
            Files.CheckPath(path);
            return File.Exists(path);
        }

        void Mark(string name)
        {
            Files.WriteNew(Path.Combine(Backup, name), "1");
        }

        public Transaction(Installation target)
        {
            this.target = target;
            target.CheckRegistration();
            var prefix = "upgrade-" + Build.Version + "-";
            var latest = Directory.Exists(target.Backups)
                ? Directory.GetDirectories(target.Backups, prefix + "*")
                    .OrderByDescending(p => p, StringComparer.Ordinal)
                    .FirstOrDefault(p => Has(p, "ready"))
                : null;
            if (latest != null) Files.CheckPath(latest);
            Interrupted = latest != null && !Has(latest, "restored")
                && (!Has(latest, "complete") || Has(latest, "restoring"));
            if (!Interrupted)
            {
                original = target.CheckVersion(out originalSize);
                Stop.Unless(new Version(original) <= new Version(Build.Version), "A newer version is already installed.");
            }
            Restore = Interrupted || original == Build.Version;
            if (Restore)
            {
                Stop.Unless(latest != null && !Has(latest, "restored"),
                    "This version is already installed. There is no matching upgrade to roll back.");
                Backup = latest;
            }
            else
                Backup = Path.Combine(target.Backups, prefix + DateTime.UtcNow.ToString("yyyyMMdd-HHmmss-fffffff")
                    + "-" + Guid.NewGuid().ToString("N"));
        }

        public string Question()
        {
            if (Restore)
                return (Interrupted ? "A previous upgrade was interrupted." : "T3 Code " + Build.Version + " is installed.")
                    + "\n\nRestore the previous application and its Windows registration? "
                    + "Your current profile, including newer conversations, will stay in place.\n\n" + Backup;
            return "Upgrade T3 Code (Beta) from " + original + " to " + Build.Version + "?\n\n" + target.Program
                + "\n\nThe upgrade will verify a private backup of your profiles and keep the original application. "
                + "This can take several minutes and several GB of free space. "
                + "Keep T3 Code closed until verification finishes.\n\n" + Backup;
        }

        public void Run(Action<string> report)
        {
            target.RequireIdle();
            if (Restore)
            {
                report("Verifying the original application and restoring it...");
                Rollback();
                return;
            }
            report("Checking the update package...");
            var size = Payload.Read(null);
            Files.PrivateDirectory(Backup);
            report("Copying and verifying the profiles. Large files can take a few minutes...");
            var validateProfiles = target.Backup(Backup, size, report);
            report("Staging the verified Windows application...");
            Files.CheckPath(Stage);
            Directory.CreateDirectory(Stage);
            Payload.Read(Stage);
            var uninstaller = Path.Combine(target.Program, Files.Uninstaller);
            Files.CopyVerified(uninstaller, Path.Combine(Stage, Files.Uninstaller));
            var expected = Files.Fingerprint(Stage);
            report("Checking the previous installation...");
            var prior = Files.Fingerprint(target.Program);
            Files.WriteNew(Path.Combine(Backup, "previous.txt"), original + "\n" + originalSize + "\n" + prior);
            try
            {
                using (target.LockProfile())
                {
                    validateProfiles();
                    int sizeBefore;
                    Stop.Unless(target.CheckVersion(out sizeBefore) == original && sizeBefore == originalSize,
                        "Another installer changed T3 Code. Close it and retry.");
                    Files.CheckPath(Saved);
                    Files.CheckPath(Stage);
                    // This marker makes either side of each rename recoverable on the next launch.
                    Mark("ready");
                    Directory.Move(target.Program, Saved);
                    Stop.Unless(Files.Fingerprint(Saved) == prior, Files.Invalid);
                    report("Installing the update...");
                    Directory.Move(Stage, target.Program);
                    report("Validating the installed files and registration...");
                    Stop.Unless(Files.Fingerprint(target.Program) == expected, Files.Invalid);
                    target.SetVersion(Build.Version, checked((int)((size + new FileInfo(uninstaller).Length + 1023) / 1024)));
                    Mark("complete");
                }
            }
            catch
            {
                if (!Has(Backup, "ready")) throw;
                try { Rollback(); }
                catch
                {
                    throw new Stop("Recovery is pending. Close T3 Code and reopen this upgrade to retry. Keep the backup.");
                }
                throw new Stop("The upgrade failed. The original application and registration were restored.");
            }
        }

        void Rollback()
        {
            target.CheckRegistration();
            target.RequireIdle();
            var record = Path.Combine(Backup, "previous.txt");
            Files.CheckPath(record);
            var fields = File.ReadAllLines(record);
            Stop.Unless(fields.Length == 3 && new Version(fields[0]) < new Version(Build.Version), Files.Invalid);
            var size = Int32.Parse(fields[1]);
            var hasOriginal = Directory.Exists(Saved);
            var source = hasOriginal ? Saved : target.Program;
            Files.CheckApp(source, fields[0]);
            Stop.Unless(Files.Fingerprint(source) == fields[2], "The previous application backup failed verification.");
            using (target.LockProfile())
            {
                target.CheckRecoveryVersion(fields[0]);
                Files.CheckPath(Saved);
                Files.CheckPath(Replaced);
                if (!Has(Backup, "restoring")) Mark("restoring");
                if (hasOriginal)
                {
                    var moveCurrent = Directory.Exists(target.Program);
                    if (moveCurrent) Directory.Move(target.Program, Replaced);
                    try { Directory.Move(Saved, target.Program); }
                    catch
                    {
                        if (moveCurrent && !Directory.Exists(target.Program)) Directory.Move(Replaced, target.Program);
                        throw;
                    }
                }
                target.SetVersion(fields[0], size);
                Stop.Unless(Files.Fingerprint(target.Program) == fields[2], Files.Invalid);
                Mark("restored");
            }
        }
    }
}
