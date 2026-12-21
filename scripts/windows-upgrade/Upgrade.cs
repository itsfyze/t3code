using System;
using System.Drawing;
using System.IO;
using System.Reflection;
using System.Runtime.Versioning;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;

[assembly: AssemblyTitle("T3 Code upgrade")]
[assembly: AssemblyProduct("T3 Code upgrade")]
[assembly: AssemblyVersion(T3Upgrade.Build.Version + ".0")]
[assembly: AssemblyFileVersion(T3Upgrade.Build.Version + ".0")]
[assembly: TargetFramework(".NETFramework,Version=v4.8")]

namespace T3Upgrade
{
    static class Upgrade
    {
        const string Title = "T3 Code upgrade";

        public static void EnableLongPaths()
        {
            AppContext.SetSwitch("Switch.System.IO.UseLegacyPathHandling", false);
            AppContext.SetSwitch("Switch.System.IO.BlockLongPaths", false);
        }

        [STAThread]
        static int Main(string[] args)
        {
            EnableLongPaths();
            try
            {
                // Verification switches are read-only. There is no silent install mode.
                if (args.Length != 0)
                {
                    if (args.Length != 1) return 2;
                    if (args[0] == "--verify") { Payload.Read(null); return 0; }
                    if (args[0] == "--check-install")
                    {
                        int size;
                        Installation.Current().CheckVersion(out size);
                        return 0;
                    }
                    return 2;
                }
                bool first;
                using (var mutex = new Mutex(true, @"Local\T3CodeUpgrade", out first))
                {
                    Stop.Unless(first, "A T3 Code upgrade is already in progress.");
                    var target = Installation.Current();
                    var operation = new Transaction(target);
                    target.RequireIdle();
                    Application.EnableVisualStyles();
                    if (MessageBox.Show(operation.Question(), Title, MessageBoxButtons.OKCancel,
                        MessageBoxIcon.Question, MessageBoxDefaultButton.Button2) != DialogResult.OK) return 2;
                    return Run(operation);
                }
            }
            catch (Exception error)
            {
                if (args.Length == 0) ShowError(error, null);
                return 1;
            }
        }

        static void ShowError(Exception error, string backup)
        {
            var message = error is Stop ? error.Message :
                "Windows could not complete the operation. Check disk space and permissions, quit T3 Code, then retry.";
            if (Directory.Exists(backup)) message += "\n\nKeep this recovery folder:\n" + backup;
            MessageBox.Show(message, Title, MessageBoxButtons.OK, MessageBoxIcon.Warning);
        }

        static int Run(Transaction operation)
        {
            bool busy = true;
            int status = 1;
            using (var dialog = new Form {
                Text = Title, StartPosition = FormStartPosition.CenterScreen, FormBorderStyle = FormBorderStyle.FixedDialog,
                ClientSize = new Size(490, 128), ControlBox = false, AutoScaleMode = AutoScaleMode.Dpi,
                Font = SystemFonts.MessageBoxFont
            })
            {
                var label = new Label { Left = 20, Top = 18, Width = 450, Height = 58 };
                dialog.Controls.Add(label);
                dialog.Controls.Add(new ProgressBar { Left = 20, Top = 83, Width = 450, Height = 16,
                    Style = ProgressBarStyle.Marquee });
                dialog.FormClosing += (sender, e) => { if (busy && e.CloseReason == CloseReason.UserClosing) e.Cancel = true; };
                dialog.Shown += async (sender, e) =>
                {
                    try
                    {
                        await Task.Run(() => operation.Run(text => dialog.Invoke(new Action(() => label.Text = text))));
                        var result = operation.Restore
                            ? "The previous application has been restored. Your current profile is unchanged."
                            : "T3 Code " + Build.Version + " is installed and verified. Open it from your usual shortcut. "
                                + "Reopen this upgrade to roll back the application.";
                        MessageBox.Show(dialog, result + "\n\nPrivate backup:\n" + operation.Backup,
                            Title, MessageBoxButtons.OK, MessageBoxIcon.Information);
                        status = 0;
                    }
                    catch (Exception error) { ShowError(error, operation.Backup); }
                    finally { busy = false; dialog.Close(); }
                };
                Application.Run(dialog);
            }
            return status;
        }
    }
}
