<script setup lang="ts">
import DefaultTheme from 'vitepress/theme';
import LanguageSwitcher from './LanguageSwitcher.vue';

const { Layout } = DefaultTheme;
</script>

<template>
  <Layout>
    <template #nav-bar-content-after>
      <LanguageSwitcher class="vp-lang-desktop" />
    </template>
    <template #nav-screen-content-after>
      <div class="vp-lang-mobile-wrap">
        <LanguageSwitcher />
      </div>
    </template>
  </Layout>
</template>
