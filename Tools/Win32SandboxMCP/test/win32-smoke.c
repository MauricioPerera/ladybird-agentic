/*
 * Copyright (c) 2026-present, the Ladybird developers.
 * SPDX-License-Identifier: BSD-2-Clause
 */

#include <windows.h>

void WINAPI WinMainCRTStartup(void)
{
    static const char result[] = "LADYBIRD_WIN32_E2E=42\r\n";
    DWORD written = 0;
    HANDLE file = CreateFileA("C:\\out\\result.txt", GENERIC_WRITE, 0, NULL, CREATE_ALWAYS,
        FILE_ATTRIBUTE_NORMAL, NULL);

    if (file == INVALID_HANDLE_VALUE)
        ExitProcess(10);
    if (!WriteFile(file, result, sizeof(result) - 1, &written, NULL) || written != sizeof(result) - 1)
        ExitProcess(11);
    if (!CloseHandle(file))
        ExitProcess(12);
    if (MessageBoxA(NULL, "Win32 result: 42", "Ladybird Win32 E2E", MB_OK) != IDOK)
        ExitProcess(13);
    ExitProcess(0);
}
