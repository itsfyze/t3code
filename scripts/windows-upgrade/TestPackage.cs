using Microsoft.Win32;
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Runtime.Versioning;
using System.Security.Cryptography;

[assembly: TargetFramework(".NETFramework,Version=v4.8")]

// Exercise the shipped assembly against two real package trees without exposing an
// unattended installation switch or calling the production installation locator.
static class TestPackage
{
    const string App = "T3 Code (Beta).exe";
    const string Uninstall = "Uninstall " + App;

    static void Require(bool valid, string message)
    {
        if (!valid) throw new Exception(message);
    }

    static IEnumerable<string> Walk(string folder)
    {
        Require((File.GetAttributes(folder) & FileAttributes.ReparsePoint) == 0, "Unexpected package link.");
        foreach (var file in Directory.GetFiles(folder))
        {
            Require((File.GetAttributes(file) & FileAttributes.ReparsePoint) == 0, "Unexpected file link.");
            yield return file;
        }
        foreach (var child in Directory.GetDirectories(folder))
            foreach (var file in Walk(child)) yield return file;
    }

    static string Hash(string file)
    {
        using (var input = File.OpenRead(file))
        using (var sha = new SHA256Cng()) return BitConverter.ToString(sha.ComputeHash(input));
    }

    static void Compare(string expected, string actual)
    {
        var files = Walk(expected).ToDictionary(file => file.Substring(expected.Length + 1), Hash);
        foreach (var installed in Walk(actual))
        {
            var relative = installed.Substring(actual.Length + 1);
            if (relative == Uninstall) continue;
            Require(files.ContainsKey(relative) && files[relative] == Hash(installed), "Package content mismatch.");
            files.Remove(relative);
        }
        Require(files.Count == 0, "Some package files were not installed.");
    }

    static int Main(string[] args)
    {
        var key = @"Software\T3FullPackageTest-" + Guid.NewGuid().ToString("N");
        try
        {
            var root = args[0];
            Require(Path.GetFileName(root).StartsWith("t3-package-") && !Directory.EnumerateDirectories(root).Any(),
                "Expected a new test directory.");
            using (var hive = Registry.CurrentUser.CreateSubKey(key))
                Exercise(hive, root, Assembly.LoadFrom(args[1]), args[2], args[3]);
            return 0;
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine("Package test failed. " + ex.GetBaseException().Message);
            return 1;
        }
        finally { Registry.CurrentUser.DeleteSubKeyTree(key, false); }
    }

    static void Exercise(RegistryKey hive, string root, Assembly package, string before, string after)
    {
        package.GetType("T3Upgrade.Upgrade", true).GetMethod("EnableLongPaths").Invoke(null, null);
        var installation = package.GetType("T3Upgrade.Installation", true);
        var transaction = package.GetType("T3Upgrade.Transaction", true);
        var home = Path.Combine(root, @"profile\.t3");
        var roaming = Path.Combine(root, "roaming");
        var local = Path.Combine(root, "local");
        var program = Path.Combine(local, @"Programs\t3code");
        var exe = Path.Combine(program, App);
        var target = Activator.CreateInstance(installation, hive, local, roaming, home);
        Require((string)installation.GetField("Program").GetValue(target) == program,
            "The test installation must be inside the fixture.");
        var versionBefore = FileVersionInfo.GetVersionInfo(Path.Combine(before, App)).FileVersion;
        var versionAfter = FileVersionInfo.GetVersionInfo(Path.Combine(after, App)).FileVersion;
        Require(new Version(versionBefore) < new Version(versionAfter), "Expected an older baseline package.");
        foreach (var previous in Walk(before))
        {
            var file = Path.Combine(program, previous.Substring(before.Length + 1));
            Directory.CreateDirectory(Path.GetDirectoryName(file));
            File.Copy(previous, file);
        }
        var uninstaller = Path.Combine(program, Uninstall);
        var shortcut = Path.Combine(root, "desktop", "T3 Code (Beta).lnk");
        var data = Path.Combine(home, @"userdata\statev2.sqlite");
        var account = Path.Combine(home, @"accounts\profile\example");
        var localState = Path.Combine(roaming, @"t3code-v2\Local State");
        foreach (var file in new[] { uninstaller, shortcut, data, account, localState })
        {
            Directory.CreateDirectory(Path.GetDirectoryName(file));
            File.WriteAllText(file, "fixture");
        }
        var flags = BindingFlags.NonPublic | BindingFlags.Static;
        var installKey = (string)installation.GetField("InstallKey", flags).GetRawConstantValue();
        var uninstallKey = (string)installation.GetField("UninstallKey", flags).GetRawConstantValue();
        using (var identity = hive.CreateSubKey(installKey))
        using (var info = hive.CreateSubKey(uninstallKey))
        {
            identity.SetValue("InstallLocation", program);
            info.SetValue("DisplayIcon", exe + ",0");
            info.SetValue("UninstallString", "\"" + uninstaller + "\" /currentuser");
            installation.GetMethod("SetVersion").Invoke(target, new object[] { versionBefore, 1234 });
            var upgrade = Activator.CreateInstance(transaction, target);
            var run = transaction.GetMethod("Run");
            var report = new object[] { new Action<string>(Console.WriteLine) };
            run.Invoke(upgrade, report);
            Compare(after, program);
            Require((string)info.GetValue("DisplayVersion") == versionAfter, "Wrong upgraded version.");
            var backup = (string)transaction.GetField("Backup").GetValue(upgrade);
            Compare(before, Path.Combine(backup, "program"));
            Require(File.ReadAllText(Path.Combine(backup, @"profiles\userdata\statev2.sqlite")) == "fixture",
                "Missing profile backup.");
            Console.WriteLine("PASS Upgrade " + versionBefore + " to " + versionAfter + " and verify all files.");
            File.WriteAllText(data, "after");
            run.Invoke(Activator.CreateInstance(transaction, target), report);
            Compare(before, program);
            Require((string)info.GetValue("DisplayVersion") == versionBefore &&
                (int)info.GetValue("EstimatedSize") == 1234 && File.ReadAllText(data) == "after",
                "Rollback did not preserve registration or the current profile.");
            foreach (var preserved in new[] { uninstaller, shortcut, account, localState })
                Require(File.ReadAllText(preserved) == "fixture", "The transaction changed a preserved file.");
            Console.WriteLine("PASS Rollback restores all files and retains newer profile data.");
        }
    }
}
