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
	uint8_t var1;
	uint8_t var2;
	uint8_t var3;
	uint8_t var4;
	uint8_t var5;
	uint8_t var6;
	uint8_t var7;
	uint8_t var8;
	uint8_t var9;
	uint8_t var10;
	uint8_t var11;
	uint8_t var12;
	uint8_t var13;
	uint8_t var14;
	uint8_t var15;
	uint8_t var16;
	uint8_t var17;
	uint8_t var18;
};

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
		if (p->var1 > 2) // direction
		{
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
	.var1 = 0,	  /* direction: 0 = down, 1 = up, 2 = bounce */
	.var2 = 255,  /* start colour R */
	.var3 = 0,	  /*              G */
	.var4 = 0,	  /*              B */
	.var5 = 0,	  /* mid colour   R */
	.var6 = 255,  /*              G */
	.var7 = 0,	  /*              B */
	.var8 = 0,	  /* end colour   R */
	.var9 = 0,	  /*              G */
	.var10 = 255, /*              B */
				  /* var11..var18 not named, so they start as 0 (spare) */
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

#define MAX_BRIGHTNESS 100	/* cap for any colour channel an effect draws (0-255) */
#define WIPE_PERIOD_MS 3000 /* time for one top-to-bottom pass */
#define WIPE_WIDTH 30		/* half the band's thickness, in map units (0-255) */

/* Wipe: a green band moves down the tree, brightest at its centre and
 * fading to off at its edges. Fills pixels[]; the caller sends it.
 */
static void draw_wipe(int64_t now)
{
	/* The band's centre starts WIPE_WIDTH above the top (255) and ends
	 * WIPE_WIDTH below the bottom (0), so it fully enters and leaves.
	 * All maths is signed: centre goes negative near the end of a pass.
	 */
	const int32_t start = 255 + WIPE_WIDTH;
	const int32_t travel = 255 + 2 * WIPE_WIDTH;
	int32_t phase = (int32_t)(now % WIPE_PERIOD_MS);			/* 0 .. period-1 */
	int32_t centre = start - (phase * travel) / WIPE_PERIOD_MS; /* multiply first */

	for (int i = 0; i < STRIP_NUM_PIXELS; i++)
	{
		pixels[i] = (struct led_rgb){0}; /* off unless the band says otherwise */

		if (!pixel_found(i))
		{
			continue;
		}

		int32_t y = map_live[i][1];
		int32_t d = abs(y - centre);
		if (d >= WIPE_WIDTH)
		{
			continue;
		}

		/* Linear fade: MAX_BRIGHTNESS at d = 0, 0 at d = WIPE_WIDTH. */
		pixels[i].g = (uint8_t)(MAX_BRIGHTNESS * (WIPE_WIDTH - d) / WIPE_WIDTH);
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