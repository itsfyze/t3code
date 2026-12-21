using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Reflection;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;

namespace T3Upgrade
{
    // Messages here may reach the user. Do not surface system exceptions or profile filenames.
    sealed class Stop : Exception
    {
        public Stop(string reason) : base(reason) { }

        public static void Unless(bool condition, string reason)
        {
            if (!condition) throw new Stop(reason);
        }
    }

    static class Files
    {
        public const string Product = "T3 Code (Beta)";
        public const string App = Product + ".exe";
        public const string Uninstaller = "Uninstall " + App;
        public const string Invalid = "The Windows application failed its integrity check.";

        public static void CheckPath(string path)
        {
            for (var dir = new DirectoryInfo(path); dir != null; dir = dir.Parent)
            {
                try
                {
                    Stop.Unless((File.GetAttributes(dir.FullName) & FileAttributes.ReparsePoint) == 0,
                        "An installation, profile or backup path is a link. Nothing will be written through links.");
                }
                catch (FileNotFoundException) { }
                catch (DirectoryNotFoundException) { }
            }
        }

        public static void PrivateDirectory(string path)
        {
            CheckPath(path);
            var acl = new DirectorySecurity();
            acl.SetAccessRuleProtection(true, false);
            var readers = new[] { WindowsIdentity.GetCurrent().User, new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null) };
            foreach (var sid in readers)
                acl.AddAccessRule(new FileSystemAccessRule(sid, FileSystemRights.FullControl,
                    InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit,
                    PropagationFlags.None, AccessControlType.Allow));
            Stop.Unless(!Directory.Exists(path), "The backup path already exists.");
            Directory.CreateDirectory(path, acl);
            CheckPath(path);
            var applied = Directory.GetAccessControl(path);
            var rules = applied.GetAccessRules(true, true, typeof(SecurityIdentifier)).Cast<FileSystemAccessRule>();
            Stop.Unless(applied.AreAccessRulesProtected && rules.All(rule =>
                readers.Contains((SecurityIdentifier)rule.IdentityReference)), "Cannot protect the backup.");
        }

        public static void WriteNew(string path, string text)
        {
            CheckPath(path);
            using (var file = new FileStream(path, FileMode.CreateNew, FileAccess.Write, FileShare.None))
            {
                var bytes = Encoding.UTF8.GetBytes(text);
                file.Write(bytes, 0, bytes.Length);
                file.Flush(true);
            }
        }

        public static string Hash(Stream input)
        {
            using (var sha = new SHA256Cng())
                return BitConverter.ToString(sha.ComputeHash(input)).Replace("-", "");
        }

        public static string Hash(string path)
        {
            using (var input = File.OpenRead(path)) return Hash(input);
        }

        public static void CopyVerified(Stream input, string target)
        {
            CheckPath(target);
            Directory.CreateDirectory(Path.GetDirectoryName(target));
            string digest;
            using (var sha = new SHA256Cng())
            using (var output = new FileStream(target, FileMode.CreateNew, FileAccess.Write, FileShare.None))
            using (var hashing = new CryptoStream(output, sha, CryptoStreamMode.Write))
            {
                input.CopyTo(hashing, 1024 * 1024);
                hashing.FlushFinalBlock();
                output.Flush(true);
                digest = BitConverter.ToString(sha.Hash).Replace("-", "");
            }
            Stop.Unless(Hash(target) == digest, "A file failed SHA-256 verification.");
        }

        public static void CopyVerified(string source, string target)
        {
            CheckPath(source);
            using (var input = File.OpenRead(source)) CopyVerified(input, target);
            File.SetLastWriteTimeUtc(target, File.GetLastWriteTimeUtc(source));
        }

        public static IEnumerable<string> Walk(string path, Action skipLink)
        {
            var attributes = File.GetAttributes(path);
            if ((attributes & FileAttributes.ReparsePoint) != 0)
            {
                Stop.Unless(skipLink != null, "The application folder contains a link.");
                skipLink();
                yield break;
            }
            if ((attributes & FileAttributes.Directory) == 0)
            {
                yield return path;
                yield break;
            }
            foreach (var child in Directory.GetFileSystemEntries(path).OrderBy(p => p, StringComparer.Ordinal))
                foreach (var item in Walk(child, skipLink)) yield return item;
        }

        public static string Fingerprint(string root)
        {
            using (var bytes = new MemoryStream())
            {
                var writer = new BinaryWriter(bytes);
                foreach (var file in Walk(root, null))
                {
                    writer.Write(file.Substring(root.Length + 1));
                    writer.Write(Hash(file));
                }
                bytes.Position = 0;
                return Hash(bytes);
            }
        }

        public static void CheckApp(string path, string version)
        {
            CheckPath(path);
            var exe = Path.Combine(path, App);
            CheckPath(exe);
            foreach (var resource in new[] { @"resources\app.asar", @"resources\server.asar" })
            {
                var file = Path.Combine(path, resource);
                CheckPath(file);
                Stop.Unless(new FileInfo(file).Length > 0, Invalid);
            }
            var metadata = FileVersionInfo.GetVersionInfo(exe);
            Stop.Unless(metadata.ProductName == Product && metadata.FileVersion == version, Invalid);
            using (var reader = new BinaryReader(File.OpenRead(exe)))
            {
                reader.BaseStream.Position = 0x3c;
                reader.BaseStream.Position = reader.ReadInt32();
                Stop.Unless(reader.ReadUInt32() == 0x4550 && reader.ReadUInt16() == 0x8664, Invalid);
            }
        }
    }

    static class Payload
    {
        // The build pins the exact ZIP made from electron-builder's win-unpacked tree.
        public static long Read(string destination)
        {
            using (var stream = Assembly.GetExecutingAssembly().GetManifestResourceStream("app.zip"))
            {
                Stop.Unless(stream != null && Files.Hash(stream) == Build.Sha256, Files.Invalid);
                stream.Position = 0;
                var paths = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                long size = 0;
                using (var zip = new ZipArchive(stream))
                {
                    foreach (var entry in zip.Entries)
                    {
                        var relative = entry.FullName.Replace('/', '\\').TrimEnd('\\');
                        Stop.Unless(relative.Length > 0 && !Path.IsPathRooted(relative) &&
                            relative.Split('\\').All(p => p.Length > 0 && p.TrimEnd(' ', '.') == p
                                && p.IndexOfAny(Path.GetInvalidFileNameChars()) == -1) &&
                            paths.Add(relative) && !relative.Equals(Files.Uninstaller, StringComparison.OrdinalIgnoreCase),
                            Files.Invalid);
                        checked { size += entry.Length; }
                        if (destination == null) continue;
                        var target = Path.Combine(destination, relative);
                        if (entry.Name.Length == 0) Directory.CreateDirectory(target);
                        else using (var input = entry.Open()) Files.CopyVerified(input, target);
                    }
                }
                foreach (var path in new[] { Files.App, @"resources\app.asar", @"resources\server.asar" })
                    Stop.Unless(paths.Contains(path), Files.Invalid);
                if (destination != null) Files.CheckApp(destination, Build.Version);
                return size;
            }
        }
    }
}
