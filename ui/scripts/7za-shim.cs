using System;
using System.Diagnostics;
using System.IO;
using System.Text;

// electron-builder extrae winCodeSign con 7za -snld. Ese archivo trae dos
// symlinks de macOS (libcrypto.dylib y libssl.dylib). Sin modo de desarrollador
// Windows devuelve el codigo 2 y el release se aborta, aunque signtool.exe ya
// quedo extraido. Este reemplazo trata ese caso como exito.
internal static class Program
{
    private static int Main(string[] args)
    {
        var dir = AppDomain.CurrentDomain.BaseDirectory;
        var real = Path.Combine(dir, "7za-real.exe");
        if (!File.Exists(real))
        {
            Console.Error.WriteLine("No esta 7za-real.exe junto al shim.");
            return 2;
        }

        var psi = new ProcessStartInfo
        {
            FileName = real,
            Arguments = JoinArgs(args),
            UseShellExecute = false,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            CreateNoWindow = true
        };

        using (var process = Process.Start(psi))
        {
            var stdout = process.StandardOutput.ReadToEnd();
            var stderr = process.StandardError.ReadToEnd();
            process.WaitForExit();
            Console.Out.Write(stdout);
            Console.Error.Write(stderr);
            if (process.ExitCode == 2 && OnlySymlinkErrors(stdout + stderr))
                return 0;
            return process.ExitCode;
        }
    }

    private static bool OnlySymlinkErrors(string text)
    {
        if (text.IndexOf("Cannot create symbolic link", StringComparison.OrdinalIgnoreCase) < 0)
            return false;
        using (var reader = new StringReader(text))
        {
            string line;
            while ((line = reader.ReadLine()) != null)
            {
                if (line.IndexOf("ERROR:", StringComparison.OrdinalIgnoreCase) < 0)
                    continue;
                if (line.IndexOf("Cannot create symbolic link", StringComparison.OrdinalIgnoreCase) < 0)
                    return false;
            }
        }
        return true;
    }

    private static string JoinArgs(string[] args)
    {
        var builder = new StringBuilder();
        foreach (var arg in args)
        {
            if (builder.Length > 0)
                builder.Append(' ');
            if (arg.IndexOfAny(new[] { ' ', '\t', '"' }) >= 0)
                builder.Append('"').Append(arg.Replace("\"", "\\\"")).Append('"');
            else
                builder.Append(arg);
        }
        return builder.ToString();
    }
}
