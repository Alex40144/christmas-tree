/*
 * Copyright (c) 2017 Linaro Limited
 * Copyright (c) 2018 Intel Corporation
 * Copyright (c) 2024 TOKITA Hiroshi
 *
 * SPDX-License-Identifier: Apache-2.0
 */

#include <errno.h>
#include <stdlib.h>
#include <string.h>
#include <math.h>

#define LOG_LEVEL 4
#include <zephyr/logging/log.h>
LOG_MODULE_REGISTER(main);

#include <zephyr/kernel.h>
#include <zephyr/drivers/led_strip.h>
#include <zephyr/device.h>
#include <zephyr/drivers/spi.h>
#include <zephyr/sys/util.h>
#include <zephyr/bluetooth/bluetooth.h>
#include <zephyr/bluetooth/hci.h>
#include <zephyr/bluetooth/conn.h>
#include <zephyr/bluetooth/uuid.h>
#include <zephyr/bluetooth/gatt.h>
#include <zephyr/sys/byteorder.h>
#include <zephyr/settings/settings.h>

#define PI_F 3.14159265358979323846f

enum q_type
{
	CMD_LIGHT_PIXEL,
	CMD_COMMIT_MAP,
	CMD_SET_PATTERN
};
struct q_msg
{
	enum q_type type;
	uint16_t data;
	uint8_t state;
};

enum mode
{
	MODE_PATTERN,
	MODE_MAPPING
};

struct pattern
{
	uint8_t id;
	uint8_t period;
	union
	{
		uint8_t raw[18];
		struct wipe_params
		{
			uint8_t direction, width;

			uint8_t start_r, start_g, start_b;
			uint8_t mid_r, mid_g, mid_b;
			uint8_t end_r, end_g, end_b;
		} wipe;
		struct bands_params
		{
			uint8_t direction, width_a, width_b;
			uint8_t a_r, a_g, a_b;
			uint8_t b_r, b_g, b_b;
		} bands;
		struct helix_params
		{
			uint8_t direction, num_stripes, width_a, width_b;
			uint8_t a_r, a_g, a_b;
			uint8_t b_r, b_g, b_b;
		} helix;
	} params;
};
BUILD_ASSERT(sizeof(struct pattern) == 20, "pattern must be exactly 20 bytes: it is the BLE and flash format");

K_MSGQ_DEFINE(q, sizeof(struct q_msg), 8, 4);

#define STRIP_NODE DT_ALIAS(led_strip)

#if DT_NODE_HAS_PROP(DT_ALIAS(led_strip), chain_length)
#define STRIP_NUM_PIXELS DT_PROP(DT_ALIAS(led_strip), chain_length)
#else
#error Unable to determine length of LED strip
#endif

#define DELAY_TIME K_MSEC(CONFIG_SAMPLE_LED_UPDATE_DELAY)

#define RGB(_r, _g, _b) {.r = (_r), .g = (_g), .b = (_b)}

static const struct led_rgb map_colour = RGB(255, 255, 255);
#define TREE_SVC_UUID_VAL BT_UUID_128_ENCODE(0x55555555, 0x1234, 0x5678, 0x1234, 0x56789abcdef5)

static const struct bt_data ad[] = {
	BT_DATA_BYTES(BT_DATA_FLAGS, (BT_LE_AD_GENERAL | BT_LE_AD_NO_BREDR)),
	BT_DATA_BYTES(BT_DATA_UUID128_ALL, TREE_SVC_UUID_VAL),
};

static const struct bt_data sd[] = {
	BT_DATA(BT_DATA_NAME_COMPLETE, CONFIG_BT_DEVICE_NAME, sizeof(CONFIG_BT_DEVICE_NAME) - 1),
};

static struct led_rgb pixels[STRIP_NUM_PIXELS];

static const struct device *const strip = DEVICE_DT_GET(STRIP_NODE);

static ssize_t write_led_vnd(struct bt_conn *conn, const struct bt_gatt_attr *attr,
							 const void *buf, uint16_t len, uint16_t offset, uint8_t flags)
{
	const uint8_t *data = buf;

	if (offset != 0 || len != 3)
	{
		return BT_GATT_ERR(BT_ATT_ERR_INVALID_ATTRIBUTE_LEN);
	}
	uint16_t pixel_id = sys_get_le16(data);
	uint8_t pixel_state = data[2];

	if (pixel_id >= STRIP_NUM_PIXELS)
	{
		return BT_GATT_ERR(BT_ATT_ERR_OUT_OF_RANGE);
	}

	LOG_INF("pixel %u -> %u", pixel_id, pixel_state);
	struct q_msg m = {.type = CMD_LIGHT_PIXEL, .data = pixel_id, .state = pixel_state};
	int err = k_msgq_put(&q, &m, K_NO_WAIT);
	if (err != 0)
	{
		return BT_GATT_ERR(BT_ATT_ERR_INSUFFICIENT_RESOURCES);
	}
	return len; /* tells the stack "accepted" */
}

static uint8_t map_staging[STRIP_NUM_PIXELS][3];
static uint8_t map_live[STRIP_NUM_PIXELS][3];
static uint16_t next_start = 0;
static ssize_t write_map_vnd(struct bt_conn *conn, const struct bt_gatt_attr *attr,
							 const void *buf, uint16_t len, uint16_t offset, uint8_t flags)
{
	const uint8_t *data = buf;

	if (offset != 0 || len < 5 || (len - 2) % 3 != 0)
	{
		return BT_GATT_ERR(BT_ATT_ERR_INVALID_ATTRIBUTE_LEN);
	}
	uint16_t pixel_id = sys_get_le16(data);
	const uint8_t count = (len - 2) / 3;

	if (pixel_id + count > STRIP_NUM_PIXELS)
	{
		return BT_GATT_ERR(BT_ATT_ERR_OUT_OF_RANGE);
	}
	if (pixel_id == 0)
	{
		next_start = 0;
	}
	if (pixel_id != next_start)
	{
		return BT_GATT_ERR(BT_ATT_ERR_VALUE_NOT_ALLOWED);
	}
	memcpy(map_staging + next_start, data + 2, count * 3);

	if (next_start + count == STRIP_NUM_PIXELS)
	{
		struct q_msg m = {.type = CMD_COMMIT_MAP, .data = 0, .state = 0};
		int err = k_msgq_put(&q, &m, K_NO_WAIT);
		if (err != 0)
		{
			return BT_GATT_ERR(BT_ATT_ERR_INSUFFICIENT_RESOURCES);
		}
	}

	next_start += count;
	return len; /* tells the stack "accepted" */
}

bool pattern_valid(const struct pattern *p)
{
	if (p->period == 0)
	{
		// this will cause divide by 0 errors so don't do it!
		return false;
	}

	switch (p->id)
	{
	case 0:
		// wipe
		if (p->params.wipe.direction > 2)
		{
			return false;
		}
		if (p->params.wipe.width == 0)
		{
			// divide by 0 case.
			return false;
		}
		break;
	case 1:
		// bands
		if (p->params.bands.direction > 7)
		{
			return false;
		}
		if (p->params.bands.width_a == 0 || p->params.bands.width_b == 0)
		{
			// divide by 0 case
			return false;
		}
		break;
	case 2:
		// helix
		if (p->params.helix.direction > 3)
		{
			return false;
		}
		if (p->params.helix.num_stripes < 1 || p->params.helix.num_stripes > 4)
		{
			// 0 would just be horizontal bands
			return false;
		}
		if (p->params.helix.width_a == 0 || p->params.helix.width_b == 0)
		{
			// divide by 0 case
			return false;
		}
		break;
	default:
		return false;
	}
	return true;
}

static struct pattern pattern_staging;
/* Built-in default: used on first boot, or if the saved pattern is missing
 * or fails validation. Wipe, 3 s per pass, top to bottom, red -> green -> blue.
 */
static struct pattern pattern_live = {
	.id = 0,	  /* 0 = wipe */
	.period = 30, /* x 100 ms = 3 s */
	.params = {
		.wipe = {
			.direction = 0, /* 0 = down, 1 = up, 2 = bounce */
			.width = 30,	/* half the band's thickness, map units (0-255) */
			.start_r = 255,
			.start_g = 0,
			.start_b = 0,
			.mid_r = 0,
			.mid_g = 255,
			.mid_b = 0,
			.end_r = 0,
			.end_g = 0,
			.end_b = 255,
			/* the remaining spare bytes aren't named, so they start as 0 */
		},
	},
};
static ssize_t write_pattern_vnd(struct bt_conn *conn, const struct bt_gatt_attr *attr,
								 const void *buf, uint16_t len, uint16_t offset, uint8_t flags)
{
	const struct pattern *p = buf;

	if (offset != 0 || len != 20)
	{
		return BT_GATT_ERR(BT_ATT_ERR_INVALID_ATTRIBUTE_LEN);
	}
	if (!pattern_valid(p))
	{
		return BT_GATT_ERR(BT_ATT_ERR_VALUE_NOT_ALLOWED);
	}

	memcpy(&pattern_staging, p, len);

	struct q_msg m = {.type = CMD_SET_PATTERN, .data = 0, .state = 0};
	int err = k_msgq_put(&q, &m, K_NO_WAIT);
	if (err != 0)
	{
		return BT_GATT_ERR(BT_ATT_ERR_INSUFFICIENT_RESOURCES);
	}
	return len;
}

static ssize_t read_pattern_vnd(struct bt_conn *conn, const struct bt_gatt_attr *attr,
								void *buf, uint16_t len, uint16_t offset)
{
	const ssize_t bytes_read = bt_gatt_attr_read(conn, attr, buf, len, offset, &pattern_live, sizeof(pattern_live));

	return bytes_read;
}
static const struct bt_uuid_128 led_rqst_cmd_uuid = BT_UUID_INIT_128(
	BT_UUID_128_ENCODE(0x55555555, 0x1234, 0x5678, 0x1234, 0x56789abcdef4));

static const struct bt_uuid_128 map_write_cmd_uuid = BT_UUID_INIT_128(
	BT_UUID_128_ENCODE(0x55555555, 0x1234, 0x5678, 0x1234, 0x56789abcdef6));

static const struct bt_uuid_128 pattern_cmd_uuid = BT_UUID_INIT_128(
	BT_UUID_128_ENCODE(0x55555555, 0x1234, 0x5678, 0x1234, 0x56789abcdef7));

static const struct bt_uuid_128 tree_svc_uuid = BT_UUID_INIT_128(TREE_SVC_UUID_VAL);

BT_GATT_SERVICE_DEFINE(vnd_svc,
					   BT_GATT_PRIMARY_SERVICE(&tree_svc_uuid),
					   BT_GATT_CHARACTERISTIC(&led_rqst_cmd_uuid.uuid,
											  BT_GATT_CHRC_WRITE,
											  BT_GATT_PERM_WRITE,
											  NULL, write_led_vnd, NULL),
					   BT_GATT_CHARACTERISTIC(&map_write_cmd_uuid.uuid,
											  BT_GATT_CHRC_WRITE,
											  BT_GATT_PERM_WRITE,
											  NULL, write_map_vnd, NULL),
					   BT_GATT_CHARACTERISTIC(&pattern_cmd_uuid.uuid,
											  BT_GATT_CHRC_WRITE | BT_GATT_CHRC_READ,
											  BT_GATT_PERM_WRITE | BT_GATT_PERM_READ,
											  read_pattern_vnd, write_pattern_vnd, NULL), );

/* Start (or restart) connectable advertising. Used at boot and after every
 * disconnect: in Zephyr, advertising stops when a phone connects and does
 * not come back on its own.
 */
static void start_advertising(void)
{
	int err = bt_le_adv_start(BT_LE_ADV_CONN_FAST_1, ad, ARRAY_SIZE(ad), sd, ARRAY_SIZE(sd));

	if (err)
	{
		LOG_ERR("Advertising failed to start (err %d)", err);
		return;
	}

	LOG_INF("Advertising started");
}

static void on_connected(struct bt_conn *conn, uint8_t err)
{
	if (err)
	{
		LOG_WRN("Connection failed (err 0x%02x)", err);
		return;
	}
	LOG_INF("Phone connected");
}

static void on_disconnected(struct bt_conn *conn, uint8_t reason)
{
	/* reason is an HCI error code, e.g. 0x13 = phone closed the link,
	 * 0x08 = link timed out (out of range).
	 */
	LOG_INF("Phone disconnected (reason 0x%02x)", reason);
}

/* Called once the stack has fully freed a finished connection. This is the
 * earliest point where advertising can be restarted successfully (doing it
 * in on_disconnected can fail because the old connection is still in use).
 */
static void on_recycled(void)
{
	start_advertising();
}

BT_CONN_CB_DEFINE(conn_callbacks) = {
	.connected = on_connected,
	.disconnected = on_disconnected,
	.recycled = on_recycled,
};

static void bt_ready(void)
{
	LOG_INF("Bluetooth initialized");
	start_advertising();
}

/* A pixel counts as found unless its map entry is (0, 0, 0). */
static bool pixel_found(int i)
{
	return map_live[i][0] != 0 || map_live[i][1] != 0 || map_live[i][2] != 0;
}

static int count_found(void)
{
	int count = 0;
	for (int i = 0; i < STRIP_NUM_PIXELS; i++)
	{
		if (pixel_found(i))
		{
			count++;
		}
	}
	return count;
}

static uint8_t pixel_angle[STRIP_NUM_PIXELS];
static void compute_pixel_angles(void)
{
	for (int i = 0; i < STRIP_NUM_PIXELS; i++)
	{
		const float angle = atan2f(map_live[i][0] - 128, map_live[i][2] - 128);
		const int32_t mapped_angle = lroundf(angle * (256.0f / (2.0f * PI_F)));
		pixel_angle[i] = mapped_angle;
	}
}

static int tree_set(const char *name, size_t len, settings_read_cb read_cb, void *cb_arg)
{
	const char *next;
	if (settings_name_steq(name, "map", &next) && !next)
	{
		if (len != sizeof(map_live))
		{
			return -EINVAL;
		}
		int read = read_cb(cb_arg, map_live, sizeof(map_live));
		return read < 0 ? read : 0;
	}
	else if (settings_name_steq(name, "pattern", &next) && !next)
	{
		if (len != sizeof(pattern_live))
		{
			return -EINVAL;
		}
		struct pattern pattern_temp;
		int read = read_cb(cb_arg, &pattern_temp, sizeof(pattern_live));
		if (read < 0)
		{
			return read;
		}
		if (!pattern_valid(&pattern_temp))
		{
			return -EINVAL;
		}
		pattern_live = pattern_temp;
		return 0;
	}
	return -ENOENT;
}

#define MAX_BRIGHTNESS 100 /* cap for any colour channel an effect draws (0-255) */

enum wipe_direction
{
	WIPE_DOWN = 0,
	WIPE_UP = 1,
	WIPE_BOUNCE = 2, /* down then back up; each leg takes one period */
};

enum band_direction
{
	DIR_TOP,
	DIR_TOP_RIGHT,
	DIR_RIGHT,
	DIR_BOTTOM_RIGHT,
	DIR_BOTTOM,
	DIR_BOTTOM_LEFT,
	DIR_LEFT,
	DIR_TOP_LEFT
};

/* Blend one colour channel from a to b. t runs 0..255: 0 gives a, 255 gives b.
 * Signed maths because (b - a) is negative when the channel fades down.
 */
static int32_t blend(int32_t a, int32_t b, int32_t t)
{
	return a + ((b - a) * t) / 255;
}

/* Wipe: a band moves along the tree's height, brightest at its centre and
 * fading to off at its edges. Its colour changes as it travels:
 * start colour -> mid colour (halfway) -> end colour.
 * Settings come from pattern_live (already validated: period and width > 0).
 * Fills pixels[]; the caller sends it.
 */
static void draw_wipe(int64_t now)
{
	const int32_t width = pattern_live.params.wipe.width;
	const int32_t period_ms = pattern_live.period * 100; /* up to 25500: too big for uint8_t */
	const uint8_t direction = pattern_live.params.wipe.direction;

	/* The band's centre travels from width above the top (255) to width
	 * below the bottom (0), so it fully enters and fully leaves the tree.
	 */
	const int32_t travel = 255 + 2 * width;

	/* --- Where is the band, once per frame ------------------------------ */
	bool going_up;
	int32_t phase;
	if (direction == WIPE_BOUNCE)
	{
		/* Two legs per cycle: first period down, second period up. */
		phase = (int32_t)(now % (2 * period_ms));
		going_up = phase >= period_ms;
		if (going_up)
		{
			phase -= period_ms;
		}
	}
	else
	{
		phase = (int32_t)(now % period_ms);
		going_up = (direction == WIPE_UP);
	}

	/* How far along this leg the band is, in map units (0..travel). */
	int32_t pos = (phase * travel) / period_ms; /* multiply first */
	int32_t centre = going_up ? (-width + pos) : (255 + width - pos);

	/* --- What colour is the band, once per frame ------------------------ */
	/* t = 0..255 through the colour sequence. For down and up, the start
	 * colour is wherever the band begins. For bounce, the colour follows
	 * height (start colour at the top, end at the bottom), so it fades
	 * smoothly back through the sequence on the way up.
	 */
	int32_t t = (pos * 255) / travel;
	if (direction == WIPE_BOUNCE && going_up)
	{
		t = 255 - t;
	}

	/* Short name for the wipe settings. The wipe struct has no type name of
	 * its own, so __typeof__ (a GCC extension) borrows it from the variable.
	 */
	const __typeof__(pattern_live.params.wipe) *w = &pattern_live.params.wipe;
	int32_t r, g, b;
	if (t < 128)
	{
		/* first half: start -> mid. Scale t 0..127 to 0..255. */
		int32_t k = (t * 255) / 127;
		r = blend(w->start_r, w->mid_r, k);
		g = blend(w->start_g, w->mid_g, k);
		b = blend(w->start_b, w->mid_b, k);
	}
	else
	{
		/* second half: mid -> end. Scale t 128..255 to 0..255. */
		int32_t k = ((t - 128) * 255) / 127;
		r = blend(w->mid_r, w->end_r, k);
		g = blend(w->mid_g, w->end_g, k);
		b = blend(w->mid_b, w->end_b, k);
	}

	/* --- Draw: the same colour for every pixel, faded by distance -------- */
	for (int i = 0; i < STRIP_NUM_PIXELS; i++)
	{
		pixels[i] = (struct led_rgb){0}; /* off unless the band says otherwise */

		if (!pixel_found(i))
		{
			continue;
		}

		int32_t y = map_live[i][1];
		int32_t d = abs(y - centre);
		if (d >= width)
		{
			continue;
		}

		/* fade: width at the centre, 0 at the edge.
		 * Channel = colour * fade/width * MAX_BRIGHTNESS/255.
		 * Biggest product: 255 * 255 * 100 = 6.5 million, fine for int32_t.
		 */
		int32_t fade = width - d;
		int32_t scale = 255 * width;
		pixels[i].r = (uint8_t)((r * fade * MAX_BRIGHTNESS) / scale);
		pixels[i].g = (uint8_t)((g * fade * MAX_BRIGHTNESS) / scale);
		pixels[i].b = (uint8_t)((b * fade * MAX_BRIGHTNESS) / scale);
	}
}

static const int16_t direction_mapping[8][2] = {
	{0, 256},
	{181, 181},
	{256, 0},
	{181, -181},
	{0, -256},
	{-181, -181},
	{-256, 0},
	{-181, 181}};

static void draw_band(int64_t now)
{
	const uint8_t width_a = pattern_live.params.bands.width_a;
	const uint8_t width_b = pattern_live.params.bands.width_b;
	const int32_t period_ms = pattern_live.period * 100; /* up to 25500: too big for uint8_t */
	const uint8_t direction = pattern_live.params.bands.direction;

	const int32_t repeat = width_a + width_b;

	const int32_t dx = direction_mapping[direction][0];
	const int32_t dy = direction_mapping[direction][1];

	int32_t phase = (int32_t)(now % (period_ms));

	int32_t offset = (phase * repeat) / period_ms;

	int32_t a_r = pattern_live.params.bands.a_r * MAX_BRIGHTNESS / 255;
	int32_t a_g = pattern_live.params.bands.a_g * MAX_BRIGHTNESS / 255;
	int32_t a_b = pattern_live.params.bands.a_b * MAX_BRIGHTNESS / 255;

	int32_t b_r = pattern_live.params.bands.b_r * MAX_BRIGHTNESS / 255;
	int32_t b_g = pattern_live.params.bands.b_g * MAX_BRIGHTNESS / 255;
	int32_t b_b = pattern_live.params.bands.b_b * MAX_BRIGHTNESS / 255;

	for (int i = 0; i < STRIP_NUM_PIXELS; i++)
	{
		pixels[i] = (struct led_rgb){0}; /* off unless the band says otherwise */

		if (!pixel_found(i))
		{
			continue;
		}

		int32_t x = map_live[i][0] - 128;
		int32_t y = map_live[i][1];
		int32_t s = (x * dx + y * dy) / 256;

		int32_t m = (s - offset + 1024) % repeat;

		pixels[i].r = m < width_a ? a_r : b_r;
		pixels[i].g = m < width_a ? a_g : b_g;
		pixels[i].b = m < width_a ? a_b : b_b;
	}
}

/* Helix direction byte: bit 0 = travel, bit 1 = lean.
 *   0 = "/" moving up     1 = "/" moving down
 *   2 = "\" moving up     3 = "\" moving down
 * Lean is as seen from the front camera. It follows from pixel_angle's
 * convention (0 = front, 64 = right of the trunk), so check it on the tree.
 */
#define HELIX_DOWN 0x01
#define HELIX_BACKSLASH 0x02

static void draw_helix(int64_t now)
{
	const struct helix_params *h = &pattern_live.params.helix;
	const int32_t period_ms = pattern_live.period * 100;
	const int32_t repeat = h->width_a + h->width_b; /* up to 510 */

	/* One trip round the tree climbs exactly num_stripes repeats, so the
	 * stripes line up where pixel_angle wraps from 255 to 0: no seam.
	 * "/" rises to the right; going right increases the angle, so the
	 * angle term must be subtracted for "/".
	 */
	const int32_t pitch = h->num_stripes * repeat; /* up to 2040 */
	const int32_t lean = (h->direction & HELIX_BACKSLASH) ? 1 : -1;

	const int32_t phase = (int32_t)(now % period_ms);
	int32_t offset = (phase * repeat) / period_ms; /* 25500 * 510: fits int32_t */
	if (h->direction & HELIX_DOWN)
	{
		offset = -offset;
	}

	const int32_t a_r = h->a_r * MAX_BRIGHTNESS / 255;
	const int32_t a_g = h->a_g * MAX_BRIGHTNESS / 255;
	const int32_t a_b = h->a_b * MAX_BRIGHTNESS / 255;
	const int32_t b_r = h->b_r * MAX_BRIGHTNESS / 255;
	const int32_t b_g = h->b_g * MAX_BRIGHTNESS / 255;
	const int32_t b_b = h->b_b * MAX_BRIGHTNESS / 255;

	for (int i = 0; i < STRIP_NUM_PIXELS; i++)
	{
		pixels[i] = (struct led_rgb){0};

		if (!pixel_found(i))
		{
			continue;
		}

		const int32_t y = map_live[i][1];
		const int32_t angle = pixel_angle[i]; /* 0-255 = one turn */

		/* multiply before dividing: 255 * 2040 = 520200, fine for int32_t */
		const int32_t s = y + lean * (angle * pitch) / 256;

		/* s can be negative (down to about -2000), and C's % keeps the sign
		 * of the left side, so fold it back into 0..repeat-1.
		 */
		int32_t m = (s - offset) % repeat;
		if (m < 0)
		{
			m += repeat;
		}

		pixels[i].r = m < h->width_a ? a_r : b_r;
		pixels[i].g = m < h->width_a ? a_g : b_g;
		pixels[i].b = m < h->width_a ? a_b : b_b;
	}
}

SETTINGS_STATIC_HANDLER_DEFINE(tree, "tree", NULL, tree_set, NULL, NULL);
int main(void)
{
	enum mode current_mode = MODE_PATTERN;
	int64_t last_map_command = 0;
	int rc;

	if (device_is_ready(strip))
	{
		LOG_INF("Found LED strip device %s", strip->name);
	}
	else
	{
		LOG_ERR("LED strip device %s is not ready", strip->name);
		return 0;
	}
	int err;
	err = settings_subsys_init();
	if (err)
	{
		LOG_WRN("Error initing settings subsys, %d", err);
	}
	err = settings_load();
	if (err)
	{
		LOG_WRN("Error loading settings, %d", err);
	}
	LOG_INF("map loaded: %d found", count_found());

	compute_pixel_angles();

	err = bt_enable(NULL);
	if (err != 0)
	{
		printk("Bluetooth init failed (err %d)\n", err);
		return 0;
	}

	bt_ready();

	while (1)
	{
		struct q_msg got;
		// read first item in queue.
		err = k_msgq_get(&q, &got, K_MSEC(20));
		if (err == 0)
		{
			switch (got.type)
			{
			case CMD_LIGHT_PIXEL:
				current_mode = MODE_MAPPING;
				last_map_command = k_uptime_get();
				memset(&pixels, 0x00, sizeof(pixels));
				if (got.state)
				{
					pixels[got.data] = map_colour;
				}
				break;
			case CMD_COMMIT_MAP:
				memcpy(map_live, map_staging, sizeof(map_live));
				err = settings_save_one("tree/map", map_live, sizeof(map_live));
				if (err)
				{
					LOG_ERR("write error: %d", err);
				}
				else
				{
					LOG_INF("map committed: %d found", count_found());
					current_mode = MODE_PATTERN;
				}
				compute_pixel_angles();
				break;
			case CMD_SET_PATTERN:
				pattern_live = pattern_staging;
				err = settings_save_one("tree/pattern", &pattern_live, sizeof(pattern_live));
				if (err)
				{
					LOG_ERR("write error: %d", err);
				}
				else
				{
					LOG_INF("pattern committed: %d", pattern_staging.id);
					current_mode = MODE_PATTERN;
				}
				break;
			default:
				LOG_INF("Unknown command");
			}
			rc = led_strip_update_rgb(strip, pixels, STRIP_NUM_PIXELS);
			if (rc)
			{
				LOG_ERR("couldn't update strip: %d", rc);
			}
		}
		else
		{
			// no message so do pattern.
			if (last_map_command < k_uptime_get() - 10000 && current_mode == MODE_MAPPING)
			{
				current_mode = MODE_PATTERN;
			}
			if (current_mode == MODE_PATTERN)
			{
				switch (pattern_live.id)
				{
				case 0:
					draw_wipe(k_uptime_get());
					break;
				case 1:
					draw_band(k_uptime_get());
					break;
				case 2:
					draw_helix(k_uptime_get());
					break;
				}
				rc = led_strip_update_rgb(strip, pixels, STRIP_NUM_PIXELS);
				if (rc)
				{
					LOG_ERR("couldn't update strip: %d", rc);
				}
			}
		}
	}

	return 0;
}