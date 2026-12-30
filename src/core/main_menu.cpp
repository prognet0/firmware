#include "main_menu.h"
#include "display.h"
#include "utils.h"
#include <globals.h>

MainMenu::MainMenu() {
    _menuItems = {
        &wifiMenu,
        &bleMenu,
        &rfMenu,
        &nrf24Menu,
        &irMenu,
#if !defined(BRUCE_NO_RFID)
        &rfidMenu,
#endif
#if !defined(BRUCE_NO_GPS)
        &gpsMenu,
#endif
#if !defined(LITE_VERSION)
#if !defined(BRUCE_NO_ETHERNET)
        &ethernetMenu,
#endif
#if !defined(BRUCE_NO_FM)
        &fmMenu,
#endif
#if !defined(BRUCE_NO_LORA)
        &loraMenu,
#endif
#endif
        &fileMenu,
#if !defined(LITE_VERSION) && !defined(DISABLE_INTERPRETER)
        &scriptsMenu,
#endif
        &clockMenu,
#if !defined(LITE_VERSION)
#if !defined(BRUCE_NO_CONNECT)
        &connectMenu,
#endif
#if !defined(BRUCE_NO_WIRE_TOOLS)
        &wireToolsMenu,
#endif
#endif
        &othersMenu,
        &configMenu,
    };

    _totalItems = _menuItems.size();

#if defined(HAS_TOUCH)
    gridPageTapHandler = [](int x, int y, int currentIndex, int &newIndex) -> bool {
        return mainMenu.handleGridPageTap(x, y, currentIndex, newIndex);
    };
#endif
}

MainMenu::~MainMenu() {}

void MainMenu::begin(void) {
    returnToMenu = false;
    options = {};

    bool gridStyle = isMainMenuGridStyle(bruceConfig.mainMenuStyle);

    // Option::hover is a plain function pointer, so both renderers stay capture-less
    // and resolve their own position from the item pointer they receive.
    bool (*renderItem)(void *menuItem, bool shouldRender) = [](void *menuItem, bool shouldRender) {
        if (!shouldRender) return false;
        drawMainBorder(false);

        MenuItemInterface *obj = static_cast<MenuItemInterface *>(menuItem);
        float scale = float((float)tftWidth / (float)240);
        if ((bruceConfigPins.rotation & 0b01) && tftWidth >= tftHeight)
            scale = float((float)tftHeight / (float)135);
        obj->draw(scale);

        // Enhanced Carousel: dimmed neighbor previews on left/right + bottom dot indicator
        int n = static_cast<int>(options.size());
        int idx = mainMenu.gridIndexOf(obj);
        if (n >= 3 && tftWidth >= 200) {
            int prevIdx = (idx - 1 + n) % n;
            int nextIdx = (idx + 1) % n;
            MenuItemInterface *prevObj = static_cast<MenuItemInterface *>(options[prevIdx].hoverPointer);
            MenuItemInterface *nextObj = static_cast<MenuItemInterface *>(options[nextIdx].hoverPointer);
            int sideY = STATUS_BAR_HEIGHT + (tftHeight - STATUS_BAR_HEIGHT - 16) / 2;
            int sideBox = 24;
            if (prevObj) prevObj->drawIconInBox(30, sideY, sideBox, bruceConfig.secColor, bruceConfig.bgColor);
            if (nextObj)
                nextObj->drawIconInBox(
                    tftWidth - 30, sideY, sideBox, bruceConfig.secColor, bruceConfig.bgColor
                );
            tft.setTextSize(FP);
            tft.setTextColor(bruceConfig.secColor, bruceConfig.bgColor);
            tft.drawString("<", 8, sideY - 4);
            tft.drawString(">", tftWidth - 14, sideY - 4);
        }
        if (n > 1) {
            int dotGap = 6;
            int activeW = 10;
            int dotW = 3;
            int totalW = (n - 1) * (dotW + dotGap) + activeW;
            int dx = (tftWidth - totalW) / 2;
            int dy = tftHeight - BORDER_OFFSET_BOTTOM - 6;
            for (int i = 0; i < n; i++) {
                int w = (i == idx) ? activeW : dotW;
                uint16_t c = (i == idx) ? bruceConfig.priColor : bruceConfig.secColor;
                tft.fillRoundRect(dx, dy, w, 3, 1, c);
                dx += w + dotGap;
            }
        }
#if defined(HAS_TOUCH)
        TouchFooter();
#endif
        return true;
    };

    if (gridStyle) {
        renderItem = [](void *menuItem, bool shouldRender) {
            if (!shouldRender) return false;
            mainMenu.drawGrid(mainMenu.gridIndexOf(static_cast<MenuItemInterface *>(menuItem)));
            return true;
        };
    }

    std::vector<String> l = bruceConfig.disabledMenus;
    for (int i = 0; i < _totalItems; i++) {
        String itemName = _menuItems[i]->getName();
        if (find(l.begin(), l.end(), itemName) == l.end()) { // If menu item is not disabled
            options.push_back(
                {// selected lambda
                 itemName,
                 [this, i]() { _menuItems[i]->optionsMenu(); },
                 false, // selected = false
                 renderItem,
                 _menuItems[i]
                }
            );
        }
    }

    // The grid needs a fresh full repaint every time we come back to the main menu,
    // since loopOptions clears the screen before the first render.
    if (gridStyle) {
        buildGridLayout(options.size());
        _gridScroll = 0;
        _gridLastIndex = -1;
        _gridRedrawAll = true;
        mainMenuGridColumns = _grid.cols;
    } else {
        mainMenuGridColumns = 0;
    }

    _currentIndex = loopOptions(options, MENU_TYPE_MAIN, "Main Menu", _currentIndex);
};

/*********************************************************************
**  Function: gridIndexOf
**  Position of a menu item inside the currently built options list.
**  The hover callback is a plain function pointer and cannot capture the
**  index, so it is resolved back from the item pointer it receives.
**********************************************************************/
int MainMenu::gridIndexOf(MenuItemInterface *item) {
    for (size_t i = 0; i < options.size(); i++) {
        if (options[i].hoverPointer == item) return (int)i;
    }
    return 0;
}

/*********************************************************************
**  Function: buildGridLayout
**  Picks the column count that makes cells (and therefore icons) as large as possible for the
**  available area, instead of just cramming in as many columns as fit at the minimum size. Only
**  falls back to the minimum size, with paging, once even one column can't make cells that big.
**********************************************************************/
void MainMenu::buildGridLayout(int itemCount) {
    const int FOOTER_H = 13;
    if (itemCount < 1) itemCount = 1;

    int targetCols = 3;
    int targetVisRows = 2;
    if (bruceConfig.mainMenuStyle == MAIN_MENU_GRID_5X2) {
        targetCols = 5;
        targetVisRows = 2;
    } else if (bruceConfig.mainMenuStyle == MAIN_MENU_GRID_4X2) {
        targetCols = 4;
        targetVisRows = 2;
    }
    if (targetCols > itemCount) targetCols = itemCount;

    int rows = (itemCount + targetCols - 1) / targetCols;
    int visRows = min(targetVisRows, rows);
    bool needScroll = rows > visRows;
    int pageTapW = needScroll ? (2 * BORDER_OFFSET_FROM_SCREEN_EDGE) : 0;

    int areaX = BORDER_OFFSET_FROM_SCREEN_EDGE + 2;
    int areaY = STATUS_BAR_HEIGHT - 1;
    int areaW = tftWidth - 2 * areaX - pageTapW;
    int areaH = tftHeight - areaY - BORDER_OFFSET_BOTTOM - FOOTER_H - 1;

    _grid.cols = targetCols;
    _grid.rows = rows;
    _grid.visibleRows = max(1, visRows);
    _grid.cellW = areaW / _grid.cols;
    _grid.cellH = areaH / _grid.visibleRows;

    _grid.labelSize = (_grid.cellW >= 8 * LW * FM) ? FM : FP;
    _grid.iconBox = _grid.cellH - LH * _grid.labelSize - 8;
    if (_grid.iconBox > _grid.cellW - 8) _grid.iconBox = _grid.cellW - 8;
    if (_grid.iconBox < 14) _grid.iconBox = 14;

    _grid.x = areaX + (areaW - _grid.cols * _grid.cellW) / 2;
    _grid.y = areaY + (areaH - _grid.visibleRows * _grid.cellH) / 2;

    _gridItemCount = itemCount;
    _gridStyle = bruceConfig.mainMenuStyle;
    _gridRotation = bruceConfigPins.rotation;
}

/*********************************************************************
**  Function: drawGrid
**  Draws the module grid highlighting `index`. Only the two cells that
**  changed are repainted unless the whole view has to come back.
**********************************************************************/
void MainMenu::drawGrid(int index) {
    int itemCount = options.size();
    if (itemCount < 1) return;
    if (index < 0 || index >= itemCount) index = 0;

    if (itemCount != _gridItemCount || _gridStyle != bruceConfig.mainMenuStyle ||
        _gridRotation != bruceConfigPins.rotation) {
        buildGridLayout(itemCount);
        mainMenuGridColumns = _grid.cols;
        _gridScroll = 0;
        _gridLastIndex = -1;
        _gridRedrawAll = true;
    }

    // Keep the selected cell inside the visible window
    int scroll = _gridScroll;
    int row = index / _grid.cols;
    if (row < scroll) scroll = row;
    else if (row >= scroll + _grid.visibleRows) scroll = row - _grid.visibleRows + 1;

    bool redrawAll = _gridRedrawAll || scroll != _gridScroll;
    _gridScroll = scroll;

    if (redrawAll) {
        for (auto &opt : options) {
            opt.w = 0;
            opt.h = 0;
        }
        drawMainBorder(false);
        tft.fillRect(
            _grid.x, _grid.y, _grid.cols * _grid.cellW, _grid.visibleRows * _grid.cellH, bruceConfig.bgColor
        );
        int first = _gridScroll * _grid.cols;
        int last = min(itemCount, first + _grid.visibleRows * _grid.cols);
        for (int i = first; i < last; i++) drawGridCell(i, i == index);
        drawGridScrollBar();
#if defined(HAS_TOUCH)
        TouchFooter();
#endif
    } else {
        if (_gridLastIndex >= 0 && _gridLastIndex != index && _gridLastIndex < itemCount)
            drawGridCell(_gridLastIndex, false);
        drawGridCell(index, true);
    }

    drawGridFooter(index, itemCount);

    _gridLastIndex = index;
    _gridRedrawAll = false;
}

void MainMenu::drawGridFooter(int index, int itemCount) {
    int fy = tftHeight - BORDER_OFFSET_BOTTOM - 12;
    int fx = BORDER_OFFSET_FROM_SCREEN_EDGE + 2;
    int fw = tftWidth - 2 * fx;
    tft.fillRect(fx, fy, fw, 11, bruceConfig.bgColor);
    tft.drawFastHLine(fx, fy, fw, bruceConfig.secColor);

    tft.setTextSize(FP);
    tft.setTextDatum(TL_DATUM);
    tft.setTextColor(bruceConfig.priColor, bruceConfig.bgColor);
    tft.drawString(options[index].label, fx + 2, fy + 2);

    String posStr = "[" + String(index + 1) + "/" + String(itemCount) + "]";
    int pw = posStr.length() * LW * FP;
    tft.setTextColor(bruceConfig.secColor, bruceConfig.bgColor);
    tft.drawString(posStr, fx + fw - pw - 2, fy + 2);
}

/*********************************************************************
**  Function: drawGridCell
**  Paints a single module cell with Cyber Outline neon highlight
**********************************************************************/
void MainMenu::drawGridCell(int index, bool selected) {
    int row = index / _grid.cols - _gridScroll;
    int col = index % _grid.cols;
    if (row < 0 || row >= _grid.visibleRows) return;

    int x = _grid.x + col * _grid.cellW;
    int y = _grid.y + row * _grid.cellH;

    options[index].x = x;
    options[index].y = y;
    options[index].w = _grid.cellW;
    options[index].h = _grid.cellH;

    uint16_t bgColor = bruceConfig.bgColor;
    uint16_t iconColor = selected ? TFT_WHITE : bruceConfig.priColor;
    uint16_t textColor = selected ? bruceConfig.priColor : bruceConfig.secColor;

    tft.fillRect(x, y, _grid.cellW, _grid.cellH, bgColor);
    if (selected) {
        tft.drawRoundRect(x + 1, y + 1, _grid.cellW - 2, _grid.cellH - 2, 4, bruceConfig.priColor);
        tft.drawRoundRect(x + 2, y + 2, _grid.cellW - 4, _grid.cellH - 4, 3, TFT_WHITE);
    } else {
        tft.drawRoundRect(x + 1, y + 1, _grid.cellW - 2, _grid.cellH - 2, 4, bruceConfig.secColor);
    }

    MenuItemInterface *item = static_cast<MenuItemInterface *>(options[index].hoverPointer);
    if (item)
        item->drawIconInBox(x + _grid.cellW / 2, y + 4 + _grid.iconBox / 2, _grid.iconBox, iconColor, bgColor);

    int maxChars = (_grid.cellW - 6) / (LW * _grid.labelSize);
    if (maxChars < 1) maxChars = 1;
    tft.setTextSize(_grid.labelSize);
    tft.setTextColor(textColor, bgColor);
    tft.drawCentreString(
        options[index].label.substring(0, maxChars),
        x + _grid.cellW / 2,
        y + _grid.cellH - LH * _grid.labelSize - 3,
        1
    );
}

/*********************************************************************
**  Function: drawGridScrollBar
**  Thin indicator on the right telling there are more rows off screen
**********************************************************************/
void MainMenu::drawGridScrollBar() {
    int barX = tftWidth - BORDER_OFFSET_FROM_SCREEN_EDGE - 4;
    int trackY = _grid.y;
    int trackH = _grid.visibleRows * _grid.cellH;

    tft.fillRect(barX, trackY, 3, trackH, bruceConfig.bgColor);
    if (_grid.rows <= _grid.visibleRows) return;

    int thumbH = max(6, trackH * _grid.visibleRows / _grid.rows);
    int thumbY = trackY + (trackH - thumbH) * _gridScroll / (_grid.rows - _grid.visibleRows);
    tft.fillRect(barX, thumbY, 3, thumbH, bruceConfig.priColor);
}

/*********************************************************************
**  Function: handleGridPageTap
**  Right-edge strip (see PAGE_TAP_W in buildGridLayout): tapping the top half jumps a full page
**  up, the bottom half a full page down. Needed because a tap can only select a cell that's
**  already on screen, unlike Prev/Next which auto-scroll into view one cell at a time.
**********************************************************************/
bool MainMenu::handleGridPageTap(int x, int y, int currentIndex, int &newIndex) {
    if (_grid.rows <= _grid.visibleRows) return false; // everything already fits on one page

    int zoneX = _grid.x + _grid.cols * _grid.cellW;
    int zoneY = _grid.y;
    int zoneW = tftWidth - BORDER_OFFSET_FROM_SCREEN_EDGE - zoneX;
    int zoneH = _grid.visibleRows * _grid.cellH;
    if (x < zoneX || x >= zoneX + zoneW || y < zoneY || y >= zoneY + zoneH) return false;

    int maxScroll = _grid.rows - _grid.visibleRows;
    int targetScroll = (y < zoneY + zoneH / 2) ? max(0, _gridScroll - _grid.visibleRows)
                                               : min(maxScroll, _gridScroll + _grid.visibleRows);

    // Keep the same column, jump to the first row of the new page.
    int col = currentIndex % _grid.cols;
    int itemCount = static_cast<int>(options.size());
    newIndex = min(targetScroll * _grid.cols + col, itemCount - 1);
    return true;
}

/*********************************************************************
**  Function: hideAppsMenu
**  Menu to Hide or show menus
**********************************************************************/

void MainMenu::hideAppsMenu() {
    auto items = this->getItems();
    int index = 0;
RESTART: // using gotos to avoid stackoverflow after many choices
    options.clear();
    for (auto item : items) {
        String label = item->getName();
        std::vector<String> l = bruceConfig.disabledMenus;
        bool enabled = find(l.begin(), l.end(), label) == l.end();
        options.push_back(
            {label,
             [this, label, enabled]() {
                 if (enabled) bruceConfig.addDisabledMenu(label);
                 else bruceConfig.removeDisabledMenu(label);
             },
             enabled}
        );
    }
    options.push_back({"Show All", [=]() { bruceConfig.disabledMenus.clear(); }, true});
    addOptionToMainMenu();
    index = loopOptions(options, index);
    bruceConfig.saveFile();
    if (!returnToMenu) goto RESTART;
}
