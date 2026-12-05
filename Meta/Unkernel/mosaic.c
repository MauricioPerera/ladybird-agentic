/* SPDX-License-Identifier: BSD-2-Clause */

/* A freestanding Linux AArch64 guest program. The base image needs no GUI
 * server or shared libraries: it supplies the framebuffer and keyboard. */
enum {
    WIDTH = 480,
    HEIGHT = 300,
    COLUMNS = 10,
    ROWS = 6,
    TILE = 36,
    GAP = 6,
    LEFT = 33,
    TOP = 27,
};

enum {
    SYS_OPENAT = 56,
    SYS_LSEEK = 62,
    SYS_READ = 63,
    SYS_WRITE = 64,
    SYS_EXIT = 93,
    AT_FDCWD = -100,
    O_WRONLY = 1,
    EV_KEY = 1,
    KEY_ESC = 1,
    KEY_R = 19,
    KEY_SPACE = 57,
    KEY_UP = 103,
    KEY_LEFT = 105,
    KEY_RIGHT = 106,
    KEY_DOWN = 108,
};

struct InputEvent {
    long seconds;
    long microseconds;
    unsigned short type;
    unsigned short code;
    int value;
};

static unsigned int pixels[WIDTH * HEIGHT];
static unsigned char painted[ROWS][COLUMNS];
static int selected_x;
static int selected_y;

static long linux_call(long number, long first, long second, long third)
{
    register long x0 __asm__("x0") = first;
    register long x1 __asm__("x1") = second;
    register long x2 __asm__("x2") = third;
    register long x8 __asm__("x8") = number;
    __asm__ volatile("svc #0" : "+r"(x0) : "r"(x1), "r"(x2), "r"(x8) : "memory");
    return x0;
}

static void rectangle(int left, int top, int width, int height, unsigned int color)
{
    for (int y = top; y < top + height; ++y)
        for (int x = left; x < left + width; ++x)
            pixels[y * WIDTH + x] = color;
}

static int draw(long framebuffer)
{
    static const unsigned int palette[] = {
        0x7fdbca, 0x95a7ff, 0xffb872, 0xf595a9, 0xc8a9ff,
    };
    rectangle(0, 0, WIDTH, HEIGHT, 0x172231);
    for (int y = 0; y < ROWS; ++y) {
        for (int x = 0; x < COLUMNS; ++x) {
            const int left = LEFT + x * (TILE + GAP);
            const int top = TOP + y * (TILE + GAP);
            const unsigned int color = painted[y][x] ? palette[(x + y * 2) % 5] : 0x28384a;
            if (x == selected_x && y == selected_y)
                rectangle(left - 2, top - 2, TILE + 4, TILE + 4, 0xe9f7fb);
            rectangle(left, top, TILE, TILE, color);
        }
    }
    return linux_call(SYS_LSEEK, framebuffer, 0, 0) == 0
        && linux_call(SYS_WRITE, framebuffer, (long)pixels, sizeof(pixels)) == sizeof(pixels);
}

static void update(unsigned short key)
{
    switch (key) {
    case KEY_LEFT:
        selected_x = (selected_x + COLUMNS - 1) % COLUMNS;
        break;
    case KEY_RIGHT:
        selected_x = (selected_x + 1) % COLUMNS;
        break;
    case KEY_UP:
        selected_y = (selected_y + ROWS - 1) % ROWS;
        break;
    case KEY_DOWN:
        selected_y = (selected_y + 1) % ROWS;
        break;
    case KEY_SPACE:
        painted[selected_y][selected_x] ^= 1;
        break;
    case KEY_R:
        for (int y = 0; y < ROWS; ++y)
            for (int x = 0; x < COLUMNS; ++x)
                painted[y][x] = 0;
        break;
    }
}

static int run(void)
{
    const long keyboard = linux_call(SYS_OPENAT, AT_FDCWD, (long)"/dev/input/event0", 0);
    const long framebuffer = linux_call(SYS_OPENAT, AT_FDCWD, (long)"/dev/fb0", O_WRONLY);
    if (keyboard < 0 || framebuffer < 0 || !draw(framebuffer))
        return 1;

    for (;;) {
        struct InputEvent event;
        if (linux_call(SYS_READ, keyboard, (long)&event, sizeof(event)) != sizeof(event))
            return 2;
        if (event.type != EV_KEY || event.value != 1)
            continue;
        if (event.code == KEY_ESC)
            return 0;
        update(event.code);
        if (!draw(framebuffer))
            return 3;
    }
}

__attribute__((noreturn)) void _start(void)
{
    linux_call(SYS_EXIT, run(), 0, 0);
    __builtin_unreachable();
}
