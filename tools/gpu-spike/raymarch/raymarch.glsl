// A small raymarched scene (Shadertoy style): a sphere bobbing inside a ring, on a checkered floor.
// raymarch.asm is the same scene for DOS; a benchmark for the GPU and worker experiments (#227).

float sphereY;

float map(vec3 p) {
  float ball = length(p - vec3(0.0, sphereY, 0.0)) - 0.6;
  vec2 q = vec2(length(p.xz) - 1.2, p.y - 0.3);
  float ring = length(q) - 0.25;
  return min(min(ball, ring), p.y);
}

vec3 normal(vec3 p) {
  const float h = 0.002;
  float a = map(p + vec3(h, -h, -h)), b = map(p + vec3(-h, -h, h));
  float c = map(p + vec3(-h, h, -h)), d = map(p + vec3(h, h, h));
  return normalize(vec3(a - b - c + d, -a - b + c + d, -a + b - c + d));
}

void mainImage(out vec4 colour, in vec2 pixel) {
  sphereY = 0.9 + 0.3 * cos(iTime * 2.0);
  vec2 uv = (pixel - 0.5 * iResolution.xy) / iResolution.y;
  vec3 ro = vec3(0.0, 1.5, -3.5);
  vec3 rd = normalize(vec3(uv.x, uv.y - 0.25, 1.2));

  float t = 0.0;
  bool hit = false;
  for (int i = 0; i < 48; i++) {
    float d = map(ro + rd * t);
    if (d < 0.002) { hit = true; break; }
    t += d;
    if (t > 20.0) break;
  }

  vec3 sky = vec3(0.35, 0.55, 0.9), col = sky;
  if (hit) {
    vec3 p = ro + rd * t;
    float diffuse = max(dot(normal(p), vec3(0.597, 0.697, -0.398)), 0.0) * 0.85 + 0.15;
    vec3 base = vec3(1.0, 0.55, 0.2);
    if (p.y < 0.01) base = vec3(mod(floor(p.x) + floor(p.z), 2.0) < 0.5 ? 0.9 : 0.35);
    col = mix(sky, base * diffuse, 1.0 - t / 20.0);
  }
  colour = vec4(col, 1.0);
}
