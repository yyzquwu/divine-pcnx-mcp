# Synthetic, ephemeral key and self-signed certificate. Never installed in any trust store.
param([string]$Dir)
$ErrorActionPreference='Stop'
$rsa=[Security.Cryptography.RSA]::Create(2048)
try {
 $req=[Security.Cryptography.X509Certificates.CertificateRequest]::new('CN=synthetic-egress-test',$rsa,[Security.Cryptography.HashAlgorithmName]::SHA256,[Security.Cryptography.RSASignaturePadding]::Pkcs1)
 $san=[Security.Cryptography.X509Certificates.SubjectAlternativeNameBuilder]::new()
 foreach($h in @('lasapcpcnx.netsmartcloud.com','lasapcnx.netsmartcloud.com','auth.netsmartcloud.com','login.microsoftonline.com','blocked.example')){$san.AddDnsName($h)}
 $req.CertificateExtensions.Add($san.Build())
 $cert=$req.CreateSelfSigned([DateTimeOffset]::UtcNow.AddMinutes(-5),[DateTimeOffset]::UtcNow.AddHours(2))
 [IO.File]::WriteAllText((Join-Path $Dir 'cert.pem'),$cert.ExportCertificatePem())
 [IO.File]::WriteAllText((Join-Path $Dir 'key.pem'),$rsa.ExportRSAPrivateKeyPem())
 $cert.Dispose()
}finally{$rsa.Dispose()}
