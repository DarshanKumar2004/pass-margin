/* Finds the sensor that went wrong, on the satellite itself. C99, one header, no heap, no other files.
 *
 *     #define WATCH_FIELDS 12
 *     #include "watch.h"
 *     static watch_t watch;                         // zeros: it starts by learning
 *     watch_event_t e;
 *     if (watch_step(&watch, readings, &e))         // the same 12 floats in the same order, at a steady pace, such as each minute
 *         beacon.bad_sensor = e.field;
 *
 * It learns for WATCH_LEARN steps how the readings follow from each other, and for as long again how far they stray. From
 * then on it names the reading that stopped fitting the others. There are no limits to set.
 * Its memory is kept twice, each with a checksum, so a flipped bit in one copy is repaired from the other. Put the watch_t in
 * memory that outlives a reset, if you have it, and it goes on where it was.
 * Part of Pass margin, https://github.com/DarshanKumar2004/pass-margin . MIT License.
 */
#ifndef WATCH_H
#define WATCH_H
#include <math.h>
#include <stdint.h>
#include <string.h>

#ifndef WATCH_FIELDS
#error "Define WATCH_FIELDS, how many readings there are, before including watch.h"
#endif
#ifndef WATCH_LEARN
#define WATCH_LEARN 10080u /* steps to learn for, and then as many to see how far readings stray: a week each, at one a minute */
#endif
#ifndef WATCH_BLOCK
#define WATCH_BLOCK 16u /* steps judged together: fewer is quicker to tell, more finds smaller faults */
#endif
#ifndef WATCH_MEMORY
#define WATCH_MEMORY (4u * WATCH_LEARN) /* steps after which old readings fade, so that seasons are followed */
#endif
#ifndef WATCH_MARGIN
#define WATCH_MARGIN 1.5f /* how far past the farthest healthy stray a reading must go: more means fewer alarms, and later */
#endif
#ifndef WATCH_COPIES
#define WATCH_COPIES 2 /* 1 halves the memory, but then a flipped bit makes it learn again */
#endif
#define WATCH_K WATCH_FIELDS

enum { WATCH_LEARNING, WATCH_MEASURING, WATCH_WATCHING };
enum { WATCH_OFF = 1, WATCH_NOISY, WATCH_STUCK, WATCH_MOVED }; /* reads wrong, jumps about, stands still, moved for the first time */

typedef struct {
    int16_t field;    /* which reading, from 0 */
    uint8_t kind;     /* WATCH_OFF and so on */
    float size;       /* 1 is worth a look, 3 is far out */
    float reads;      /* what it says */
    float should;     /* what the others make of it (WATCH_OFF), or what it was before */
} watch_event_t;

typedef struct {
    uint32_t steps;                         /* so far in this phase */
    uint32_t seen;                          /* steps learned from, up to WATCH_MEMORY */
    uint8_t phase;
    uint8_t in_block;
    uint8_t spell;                          /* which of the three peaks is being measured */
    uint8_t recent;                         /* bits: which of the last blocks were odd */
    uint32_t wrong;                         /* steps in this spell with something wrong */
    watch_event_t now;                      /* what the last block found */
    int16_t suspect;                        /* the reading that was odd in them */
    uint8_t left_out[WATCH_K];              /* 1 told to ignore it, 2 has never moved, 3 is a counter */
    float mean[WATCH_K], cross[WATCH_K * (WATCH_K + 1) / 2]; /* the average, and how readings move together */
    float at[WATCH_K], scale[WATCH_K], w[WATCH_K][WATCH_K];  /* the model in use */
    float sum[WATCH_K], sq[WATCH_K], reads[WATCH_K];         /* of this block */
    float usual[2][WATCH_K], peak[3][2][WATCH_K], limit[2][WATCH_K]; /* peaks of the last three spells */
    float last[WATCH_K];
    uint32_t still[WATCH_K], stillest[WATCH_K], rises[WATCH_K], falls[WATCH_K];
} watch_state_t;

typedef struct {
    struct { watch_state_t s; uint32_t check; } copy[WATCH_COPIES];
    uint32_t repaired; /* how often a copy was put right */
    uint32_t relearned; /* how often most of a spell was wrong, so it took that as how the satellite is now */
    uint32_t restarts; /* how often both were damaged, so it began to learn again */
} watch_t;

static inline uint32_t watch_sum_(const watch_state_t *s) { /* CRC-32, never 0 for a cleared state */
    const uint8_t *p = (const uint8_t *)s;
    static const uint32_t t[16] = {0x00000000u, 0x1DB71064u, 0x3B6E20C8u, 0x26D930ACu, 0x76DC4190u, 0x6B6B51F4u, 0x4DB26158u, 0x5005713Cu,
                                   0xEDB88320u, 0xF00F9344u, 0xD6D6A3E8u, 0xCB61B38Cu, 0x9B64C2B0u, 0x86D3D2D4u, 0xA00AE278u, 0xBDBDF21Cu};
    uint32_t c = 0xFFFFFFFFu;
    size_t i;
    for (i = 0; i < sizeof *s; i++) {
        c ^= p[i];
        c = (c >> 4) ^ t[c & 15];
        c = (c >> 4) ^ t[c & 15];
    }
    return ~c;
}

/* Forget everything and learn again, after a change to the satellite. */
static inline void watch_restart(watch_t *w) { memset(w->copy, 0, sizeof w->copy); }

/* The copy that is whole, put right from the other one if need be. */
static inline watch_state_t *watch_open_(watch_t *w) {
    int i, good = 0;
    while (good < WATCH_COPIES && watch_sum_(&w->copy[good].s) != w->copy[good].check) good++;
    if (good == WATCH_COPIES) {
        const uint8_t *p = (const uint8_t *)w->copy;
        size_t n = 0;
        while (n < sizeof w->copy && !p[n]) n++;
        if (n < sizeof w->copy) w->restarts++; /* not simply the first start */
        watch_restart(w);
        return &w->copy[0].s;
    }
    for (i = 0; i < WATCH_COPIES; i++)
        if (i < good || (i > good && watch_sum_(&w->copy[i].s) != w->copy[i].check)) { w->copy[i] = w->copy[good]; w->repaired++; }
    return &w->copy[0].s;
}
static inline void watch_close_(watch_t *w) {
    int i;
    w->copy[0].check = watch_sum_(&w->copy[0].s);
    for (i = 1; i < WATCH_COPIES; i++) w->copy[i] = w->copy[0];
}

static inline float *watch_cross_(watch_state_t *s, int i, int j) { return &s->cross[i >= j ? i * (i + 1) / 2 + j : j * (j + 1) / 2 + i]; }

/* Works out from what was learned how each reading follows from the others. */
static inline void watch_solve_(watch_state_t *s) {
    int i, j, k;
    for (i = 0; i < WATCH_K; i++) {
        float v = *watch_cross_(s, i, i);
        s->at[i] = s->mean[i];
        s->scale[i] = v > 0 ? sqrtf(v) : 0;
        if (s->left_out[i] == 2 && s->scale[i] > 0) s->left_out[i] = 0;
        if (!s->left_out[i] && !(s->scale[i] > 1e-6f * fabsf(s->mean[i]))) s->left_out[i] = 2;
        if (!s->left_out[i] && s->rises[i] > s->seen / 2 && s->falls[i] < s->rises[i] / 50) s->left_out[i] = 3;
    }
    for (i = 0; i < WATCH_K; i++)
        for (j = 0; j < WATCH_K; j++)
            s->w[i][j] = s->left_out[i] || s->left_out[j] ? (float)(i == j) : *watch_cross_(s, i, j) / (s->scale[i] * s->scale[j]) + (i == j ? .003f : 0);
    for (k = 0; k < WATCH_K; k++) { /* turned inside out, in place */
        float d = 1 / s->w[k][k];
        s->w[k][k] = 1;
        for (j = 0; j < WATCH_K; j++) s->w[k][j] *= d;
        for (i = 0; i < WATCH_K; i++) {
            float f = s->w[i][k];
            if (i == k || f == 0) continue;
            s->w[i][k] = 0;
            for (j = 0; j < WATCH_K; j++) s->w[i][j] -= f * s->w[k][j];
        }
    }
    for (j = 0; j < WATCH_K; j++) {
        float d = s->w[j][j];
        for (i = 0; i < WATCH_K; i++) s->w[i][j] /= d; /* readings times this = each one less what the others make of it */
    }
}

static inline void watch_learn_(watch_state_t *s, const float *x) {
    float d[WATCH_K], share;
    int i, j;
    if (s->seen < WATCH_MEMORY) s->seen++;
    share = 1 / (float)s->seen;
    for (i = 0; i < WATCH_K; i++) { d[i] = x[i] - s->mean[i]; s->mean[i] += d[i] * share; }
    for (i = 0; i < WATCH_K; i++)
        for (j = 0; j <= i; j++) { float *c = watch_cross_(s, i, j); *c += share * ((1 - share) * d[i] * d[j] - *c); }
}

/* One block is full: fills e if something is wrong. */
static inline void watch_judge_(watch_state_t *s, watch_event_t *e) {
    float far = 0, n = (float)WATCH_BLOCK, off[WATCH_K];
    int i, j, kind = 0, top = 0;
    for (j = 0; j < WATCH_K; j++) {
        float mean = s->sum[j] / n, var = s->sq[j] / n - mean * mean, v[2];
        v[0] = mean; v[1] = var > 0 ? sqrtf(var) : 0;
        off[j] = 0;
        for (i = 0; i < 2; i++) {
            float d;
            if (s->phase == WATCH_MEASURING) { /* the average of all blocks so far, and the farthest from it */
                float blocks = (float)(s->steps / WATCH_BLOCK) + 1;
                s->usual[i][j] += (v[i] - s->usual[i][j]) / blocks;
            }
            d = v[i] - s->usual[i][j];
            if (s->phase == WATCH_WATCHING && !s->left_out[j]) {
                float f = d / s->limit[i][j];
                if (i == 0) { off[j] = f; f = fabsf(f); }
                if (f > far) { far = f; top = j; kind = i; }
            }
            v[i] = fabsf(d);
        }
        if (s->phase == WATCH_MEASURING || far <= 1)
            for (i = 0; i < 2; i++) if (v[i] > s->peak[s->spell][i][j]) s->peak[s->spell][i][j] = v[i];
        s->sum[j] = s->sq[j] = 0;
    }
    if (s->phase != WATCH_WATCHING) return;
    s->recent = (uint8_t)((s->recent << 1) & 7);
    if (far > 1) {
        float shift = 0;
        if (kind == 0) { /* one wrong reading spoils what is made of the others too: which one explains it all? */
            float best = -1;
            for (i = 0; i < WATCH_K; i++) {
                float dot = 0, size = 0;
                if (s->left_out[i]) continue;
                for (j = 0; j < WATCH_K; j++) if (!s->left_out[j]) { float m = s->w[i][j] / s->limit[0][j]; dot += m * off[j]; size += m * m; }
                if (dot * dot / size > best) { best = dot * dot / size; top = i; shift = dot / size * s->scale[i]; }
            }
        }
        if (s->suspect != top) s->recent = 0;
        s->suspect = (int16_t)top;
        s->recent |= 1;
        if (far >= 2 || s->recent & 6) {
            e->field = (int16_t)top; e->kind = kind ? WATCH_NOISY : WATCH_OFF; e->size = far;
            e->reads = s->reads[top] / n; e->should = e->reads - shift;
        }
    }
}

/* Call it at a steady pace with the newest readings. Returns 1 and fills e while something is wrong. */
static inline int watch_step(watch_t *w, const float *readings, watch_event_t *e) {
    watch_state_t *s = watch_open_(w);
    float x[WATCH_K];
    int i, j, wrong = 0;
    e->field = -1; e->kind = 0; e->size = 0; e->reads = 0; e->should = 0;
    for (i = 0; i < WATCH_K; i++) {
        float v = readings[i];
        if (!(v - v == 0)) v = s->last[i]; /* not a number: hold the last one, and it will count as stuck */
        x[i] = v;
        if (s->seen) {
            if (v > s->last[i]) s->rises[i] += s->phase == WATCH_LEARNING;
            if (v < s->last[i]) s->falls[i] += s->phase == WATCH_LEARNING;
            if (v != s->last[i]) {
                if (s->left_out[i] == 2 && s->phase == WATCH_WATCHING) { e->field = (int16_t)i; e->kind = WATCH_MOVED; e->size = 2; e->reads = v; e->should = s->last[i]; wrong = 1; }
                s->still[i] = 0;
            } else if (s->still[i] < 0xFFFFFFFFu) s->still[i]++;
            if (s->phase != WATCH_WATCHING) { if (s->still[i] > s->stillest[i]) s->stillest[i] = s->still[i]; }
            else if (!s->left_out[i] && s->still[i] > 3 * s->stillest[i] + 2 * WATCH_BLOCK) {
                e->field = (int16_t)i; e->kind = WATCH_STUCK; e->size = (float)s->still[i] / (float)(3 * s->stillest[i] + 2 * WATCH_BLOCK); e->reads = e->should = v; wrong = 1;
            }
        }
        s->last[i] = v;
    }
    if (s->phase != WATCH_WATCHING || !(s->recent & 1)) watch_learn_(s, x);
    s->steps++;
    if (s->phase != WATCH_LEARNING) {
        float z[WATCH_K];
        for (i = 0; i < WATCH_K; i++) {
            z[i] = s->left_out[i] ? 0 : (x[i] - s->at[i]) / s->scale[i];
            z[i] = z[i] > 20 ? 20 : z[i] < -20 ? -20 : z[i];
            s->reads[i] += x[i];
        }
        for (j = 0; j < WATCH_K; j++) {
            float r = 0;
            for (i = 0; i < WATCH_K; i++) r += z[i] * s->w[i][j];
            s->sum[j] += r; s->sq[j] += r * r;
        }
        if (++s->in_block == WATCH_BLOCK) {
            memset(&s->now, 0, sizeof s->now);
            s->now.field = -1;
            s->in_block = 0;
            watch_judge_(s, &s->now);
            memset(s->reads, 0, sizeof s->reads);
        }
        if (!wrong && s->now.kind) { *e = s->now; wrong = 1; }
        s->wrong += (uint32_t)wrong;
    }
    if (s->phase != WATCH_LEARNING && !s->in_block && s->steps >= WATCH_LEARN / 3 * (s->spell + 1u)) { /* a spell is over */
        if (s->phase == WATCH_WATCHING && s->wrong > WATCH_LEARN / 6) { /* wrong for days: that is how it is now, or a sensor is dead */
            uint8_t told[WATCH_K];
            for (i = 0; i < WATCH_K; i++) told[i] = s->left_out[i] == 1;
            memset(s, 0, sizeof *s);
            for (i = 0; i < WATCH_K; i++) { s->left_out[i] = told[i]; s->last[i] = x[i]; }
            w->relearned++;
            watch_close_(w);
            return wrong;
        }
        s->wrong = 0;
        s->spell = (uint8_t)((s->spell + 1) % 3);
        if (s->phase == WATCH_WATCHING || !s->spell)
            for (i = 0; i < 2; i++)
                for (j = 0; j < WATCH_K; j++) { /* the middle one of three, so a fault while it measured does not blind it */
                    float a = s->peak[0][i][j], b = s->peak[1][i][j], c = s->peak[2][i][j];
                    float mid = a > b ? (b > c ? b : a > c ? c : a) : (a > c ? a : b > c ? c : b);
                    s->limit[i][j] = WATCH_MARGIN * mid + .02f;
                }
        for (i = 0; i < 2; i++) for (j = 0; j < WATCH_K; j++) s->peak[s->spell][i][j] = 0;
        if (!s->spell) { s->steps = 0; s->phase = WATCH_WATCHING; if (!s->recent) watch_solve_(s); }
    } else if (s->phase == WATCH_LEARNING && s->steps >= WATCH_LEARN) {
        s->steps = 0; s->phase = WATCH_MEASURING;
        watch_solve_(s);
    }
    watch_close_(w);
    return wrong;
}

/* From the ground: leave a reading out, once you know it is broken, so that others are still watched. 0 takes it back in. */
static inline void watch_ignore(watch_t *w, int field, int ignore) {
    watch_state_t *s = watch_open_(w);
    s->left_out[field] = ignore ? 1 : 0;
    if (s->phase != WATCH_LEARNING) watch_solve_(s);
    watch_close_(w);
}
#endif
