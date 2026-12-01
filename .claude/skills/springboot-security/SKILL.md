---
name: springboot-security
description: Spring Security 7 / Spring Boot 4 patterns for the filter chain, JWT resource server, CSRF/CORS for cookie vs token APIs, method security with ownership checks, password encoding, actuator exposure, and secrets. Use when adding or reviewing authentication, authorization, or security configuration in a Spring Boot service.
metadata:
  origin: ECC (MIT), adapted for Spring Boot 4.x / Spring Security 7
---

# Spring Boot Security (Boot 4 / Security 7)

Generic input validation, SQL injection, and PII-logging rules live in `security-review`; this skill covers Spring-specific wiring.

## When to Activate

- Writing or changing a `SecurityFilterChain`
- Accepting JWT/OAuth2 bearer tokens, or session cookies from a browser
- Adding `@PreAuthorize` / ownership checks
- Storing passwords, exposing actuator endpoints, wiring secrets

## Filter Chain + JWT Resource Server

Do not hand-roll a `OncePerRequestFilter` that parses `Authorization: Bearer`. Use the resource server (`spring-boot-starter-security-oauth2-resource-server`): it validates signature, `exp`/`nbf`, and issuer, and returns proper 401/`WWW-Authenticate`.

```java
@Configuration
@EnableMethodSecurity
class SecurityConfig {

  @Bean
  SecurityFilterChain api(HttpSecurity http) throws Exception {
    http
      .securityMatcher("/api/**")
      .authorizeHttpRequests(a -> a
        .requestMatchers(HttpMethod.GET, "/api/public/**").permitAll()
        .anyRequest().authenticated())            // deny by default
      .oauth2ResourceServer(o -> o.jwt(Customizer.withDefaults()))
      .sessionManagement(s -> s.sessionCreationPolicy(SessionCreationPolicy.STATELESS))
      .csrf(c -> c.disable())                     // bearer-token API only, see CSRF below
      .cors(Customizer.withDefaults());
    return http.build();
  }
}
```

```yaml
spring.security.oauth2.resourceserver.jwt:
  issuer-uri: https://idp.example.com/realms/app   # discovers JWKs + validates iss
  audiences: [orders-api]                           # validates aud
```

Custom decoder (only if properties are not enough):

```java
@Bean
JwtDecoder jwtDecoder(@Value("${jwt.issuer}") String issuer) {
  NimbusJwtDecoder decoder = JwtDecoders.fromIssuerLocation(issuer);
  decoder.setJwtValidator(JwtValidators.createDefaultWithValidators(
      new JwtIssuerValidator(issuer), new JwtAudienceValidator("orders-api")));
  return decoder;
}
```

- Map scopes/roles with a `JwtAuthenticationConverter` (`JwtGrantedAuthoritiesConverter#setAuthoritiesClaimName`) instead of parsing claims in controllers.
- Never accept `alg: none` or symmetric keys shared with clients; prefer asymmetric (RS/ES) keys from JWKs.

## CSRF and CORS: Cookie vs Token

| Client auth | CSRF | CORS |
|---|---|---|
| Bearer token in `Authorization` header (SPA/mobile/service) | Disable — browsers do not attach it automatically | Explicit origins; `allowCredentials(false)` |
| Session/JWT **cookie** (browser) | **Keep enabled** (`csrf(c -> c.spa())` for SPAs reading the `XSRF-TOKEN` cookie) | Explicit origins + `allowCredentials(true)`; never `*` with credentials |

Cookies: `HttpOnly`, `Secure`, `SameSite=Lax` or `Strict`.

```java
@Bean
CorsConfigurationSource corsConfigurationSource() {
  var c = new CorsConfiguration();
  c.setAllowedOrigins(List.of("https://app.example.com"));
  c.setAllowedMethods(List.of("GET", "POST", "PUT", "DELETE"));
  c.setAllowedHeaders(List.of("Authorization", "Content-Type"));
  var src = new UrlBasedCorsConfigurationSource();
  src.registerCorsConfiguration("/api/**", c);
  return src;   // picked up by http.cors(Customizer.withDefaults())
}
```

## Method Security and Ownership

Role checks alone allow IDOR. Check ownership of the resource, not just the role.

```java
@PreAuthorize("hasAuthority('SCOPE_orders:write') and @orderAuthz.isOwner(#id, authentication)")
@DeleteMapping("/orders/{id}")
ResponseEntity<Void> delete(@PathVariable UUID id) { ... }

@Component("orderAuthz")
class OrderAuthz {
  private final OrderRepository repo;
  OrderAuthz(OrderRepository repo) { this.repo = repo; }
  boolean isOwner(UUID id, Authentication auth) {
    return repo.existsByIdAndOwnerId(id, auth.getName());
  }
}
```

- Or scope the query itself: `repo.findByIdAndOwnerId(id, auth.getName())` → 404 when not owned.
- `@PostAuthorize("returnObject.ownerId == authentication.name")` for reads where the check needs the loaded entity.
- `@PreAuthorize` works through Spring proxies: self-invocation and private methods bypass it.

## Password Encoding

```java
@Bean
PasswordEncoder passwordEncoder() {
  return PasswordEncoderFactories.createDelegatingPasswordEncoder(); // {bcrypt} default, upgradeable
}
```

- Stored hashes carry an `{id}` prefix, so you can change algorithms later without breaking existing hashes. Implement `UserDetailsPasswordService` to re-hash on login.
- Argon2: `Argon2PasswordEncoder.defaultsForSpringSecurity_v5_8()` (needs BouncyCastle on the classpath).
- Never hash passwords by hand or with fast hashes (SHA-256, MD5).

## Security Headers

Defaults are already good (HSTS on HTTPS, `X-Content-Type-Options`, `X-Frame-Options: DENY`, cache control). Add only CSP/referrer policy. Leave out `xssProtection` because browsers ignore that header now and Spring already writes `X-XSS-Protection: 0`.

```java
http.headers(h -> h
  .contentSecurityPolicy(csp -> csp.policyDirectives("default-src 'self'"))
  .referrerPolicy(r -> r.policy(ReferrerPolicyHeaderWriter.ReferrerPolicy.NO_REFERRER)));
```

## Actuator Exposure

```yaml
management:
  endpoints.web.exposure.include: health,info,prometheus   # never "*"
  endpoint.health.show-details: when-authorized
  server.port: 8081   # optional: management on an internal-only port
```

```java
@Bean @Order(1)
SecurityFilterChain actuator(HttpSecurity http) throws Exception {
  http.securityMatcher(EndpointRequest.toAnyEndpoint())   // ...boot.security.autoconfigure.actuate.web.servlet
      .authorizeHttpRequests(a -> a
        .requestMatchers(EndpointRequest.to("health", "info")).permitAll()
        .anyRequest().hasRole("OPS"));
  return http.build();
}
```

`heapdump`, `env`, `configprops`, `loggers`, and `threaddump` can leak secrets or change runtime state. Keep them unexposed or admin-only.

## Secrets

- Keep credentials out of `application.yml`. Use `${DB_PASSWORD}` placeholders, a K8s secret mounted via `spring.config.import=configtree:/run/secrets/`, or Vault/cloud secret manager.
- Rotate DB and signing credentials. JWK rotation is automatic with `issuer-uri`.

## Rate Limiting

Prefer the API gateway, or a Redis-backed limiter that is shared across instances. A per-instance in-memory `Map<ip, Bucket>` is unbounded and resets on restart. If you use Bucket4j 8, use the builder API because `Bandwidth.classic`/`Refill.*` are deprecated:

```java
Bucket.builder()
  .addLimit(Bandwidth.builder().capacity(100).refillGreedy(100, Duration.ofMinutes(1)).build())
  .build();
```

## Checklist

- [ ] Resource server validates signature, `exp`, `iss`, `aud`; no custom token filter
- [ ] `anyRequest().authenticated()` (or `denyAll()`) closes every chain
- [ ] CSRF enabled for any cookie-authenticated browser flow
- [ ] CORS origins explicit; no `*` with credentials
- [ ] Ownership enforced in `@PreAuthorize` or the query, not just roles
- [ ] `DelegatingPasswordEncoder` (bcrypt/argon2)
- [ ] Actuator exposure minimal and secured
- [ ] Secrets externalized; dependency CVE scan in CI (see `security-review`, `verification-loop`)
