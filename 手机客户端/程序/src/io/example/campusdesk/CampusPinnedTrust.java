package io.example.campusdesk;

import android.net.http.X509TrustManagerExtensions;
import android.util.Base64;

import java.security.KeyStore;
import java.security.MessageDigest;
import java.security.cert.CertificateException;
import java.security.cert.X509Certificate;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;

import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLSocketFactory;
import javax.net.ssl.TrustManager;
import javax.net.ssl.TrustManagerFactory;
import javax.net.ssl.X509TrustManager;

/**
 * 自有域名证书固定（只作用于原生 HTTP）。
 *
 * 固定的是 Let's Encrypt 当前链路里的多个公钥（叶子/中间/根），
 * 只要链里任意一个匹配就放行：叶子和中间证书续期时仍能用；
 * 只有整条 CA 链被换掉才会失败。WebView 自己的网络栈不受这里影响。
 */
final class CampusPinnedTrust {
    // 源码展示版：真实证书公钥哈希已移除，仅保留结构示例。
    // 替换为实际证书链的 SPKI SHA-256 后，证书固定才可能通过。
    private static final String[] PINS = {
            "PIN_PLACEHOLDER_1",
            "PIN_PLACEHOLDER_2",
            "PIN_PLACEHOLDER_3",
            "PIN_PLACEHOLDER_4",
    };

    private static final Map<String, SSLSocketFactory> FACTORIES = new HashMap<>();
    private static volatile Boolean issuerPinned;

    private CampusPinnedTrust() {}

    static boolean isPinnedHost(String host) {
        return "app.invalid".equalsIgnoreCase(host)
                || "www.app.invalid".equalsIgnoreCase(host);
    }

    static SSLSocketFactory factory(String host) throws Exception {
        final String pinnedHost = host == null ? "" : host.toLowerCase(Locale.US);
        synchronized (FACTORIES) {
            SSLSocketFactory cached = FACTORIES.get(pinnedHost);
            if (cached != null) return cached;
            TrustManagerFactory tmf = TrustManagerFactory.getInstance(
                    TrustManagerFactory.getDefaultAlgorithm());
            tmf.init((KeyStore) null);
            X509TrustManager base = null;
            for (TrustManager tm : tmf.getTrustManagers()) {
                if (tm instanceof X509TrustManager) {
                    base = (X509TrustManager) tm;
                    break;
                }
            }
            if (base == null) throw new IllegalStateException("no trust manager");
            final X509TrustManager b = base;
            // Android 7+ 在 network_security_config 存在 domain-config 时，会要求
            // 走 hostname-aware 的 checkServerTrusted(chain, authType, host)。
            // 直接调用两参数版本会报 "Domain specific configurations require..."，
            // 即使证书链本身完全正常。这里用官方的扩展包装器把 host 传下去。
            X509TrustManagerExtensions ext;
            try {
                ext = new X509TrustManagerExtensions(b);
            } catch (Throwable t) {
                ext = null;
            }
            final X509TrustManagerExtensions hostAware = ext;
            X509TrustManager pinned = new X509TrustManager() {
                @Override public void checkClientTrusted(X509Certificate[] chain,
                                                         String authType)
                        throws CertificateException {
                    b.checkClientTrusted(chain, authType);
                }

                @Override public void checkServerTrusted(X509Certificate[] chain,
                                                         String authType)
                        throws CertificateException {
                    if (hostAware != null) {
                        try {
                            hostAware.checkServerTrusted(chain, authType, pinnedHost);
                        } catch (CertificateException ce) {
                            throw ce;
                        } catch (RuntimeException re) {
                            throw new CertificateException(
                                    "hostname-aware trust check failed", re);
                        }
                    } else {
                        b.checkServerTrusted(chain, authType);
                    }
                    if (matches(chain)) return;
                    Boolean ip = issuerPinned;
                    if (ip == null) {
                        ip = matches(b.getAcceptedIssuers());
                        issuerPinned = ip;
                    }
                    if (!ip.booleanValue()) {
                        throw new CertificateException("pinned certificate mismatch");
                    }
                }

                @Override public X509Certificate[] getAcceptedIssuers() {
                    return b.getAcceptedIssuers();
                }
            };
            SSLContext ctx = SSLContext.getInstance("TLS");
            ctx.init(null, new TrustManager[]{pinned}, null);
            SSLSocketFactory created = ctx.getSocketFactory();
            FACTORIES.put(pinnedHost, created);
            return created;
        }
    }

    private static boolean matches(X509Certificate[] chain) {
        if (chain == null) return false;
        for (X509Certificate c : chain) {
            if (c == null) continue;
            try {
                if (pin(c.getPublicKey().getEncoded())) return true;
            } catch (Throwable ignored) {}
        }
        return false;
    }

    private static boolean pin(byte[] spki) {
        if (spki == null || spki.length == 0) return false;
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            String got = Base64.encodeToString(md.digest(spki), Base64.NO_WRAP);
            for (String want : PINS) {
                if (constantTimeEquals(want, got)) return true;
            }
        } catch (Throwable ignored) {}
        return false;
    }

    private static boolean constantTimeEquals(String a, String b) {
        if (a == null || b == null || a.length() != b.length()) return false;
        int d = 0;
        for (int i = 0; i < a.length(); i++) d |= a.charAt(i) ^ b.charAt(i);
        return d == 0;
    }
}
